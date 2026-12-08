use std::{
    collections::HashMap,
    convert::Infallible,
    net::Ipv4Addr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use futures_util::stream;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Empty, StreamBody};
use hyper::{
    body::{Bytes, Frame, Incoming},
    header,
    service::service_fn,
    Method, Request, Response, StatusCode,
};
use hyper_util::rt::TokioIo;
use reqwest::{
    cookie::{CookieStore, Jar},
    Client, RequestBuilder, Url,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::State;
use tokio::{net::TcpListener, sync::OnceCell};
use uuid::Uuid;

const AUTH: &str = "SYNO.API.Auth";
const SESSION: &str = "audiostation";
const SEARCH: &str = "SYNO.AudioStation.Search";
const SONG: &str = "SYNO.AudioStation.Song";
const ALBUM: &str = "SYNO.AudioStation.Album";
const PLAYLIST: &str = "SYNO.AudioStation.Playlist";
const LYRICS: &str = "SYNO.AudioStation.Lyrics";
const COVER: &str = "SYNO.AudioStation.Cover";
const STREAM: &str = "SYNO.AudioStation.Stream";
const API_INFO_QUERY: &str = "SYNO.API.Auth,SYNO.AudioStation.Search,SYNO.AudioStation.Song,SYNO.AudioStation.Album,SYNO.AudioStation.Playlist,SYNO.AudioStation.Lyrics,SYNO.AudioStation.Cover,SYNO.AudioStation.Stream";
const OTP_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Default)]
pub struct Synology {
    sessions: Arc<Mutex<HashMap<String, Session>>>,
    pending_logins: Mutex<HashMap<String, PendingLogin>>,
    media_port: OnceCell<u16>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Login {
    id: String,
    address: String,
    account: String,
    password: String,
    otp: Option<String>,
    challenge: Option<String>,
    allow_invalid_certificate: bool,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum LoginResult {
    Connected,
    Otp {
        challenge: Option<String>,
        message: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiInfo {
    path: String,
    min_version: u32,
    max_version: u32,
}

#[derive(Clone)]
struct Nas {
    base: Url,
    client: Client,
    cookies: Arc<Jar>,
    apis: Arc<HashMap<String, ApiInfo>>,
}

#[derive(Clone)]
struct PendingLogin {
    nas: Nas,
    account: String,
    allow_invalid_certificate: bool,
    challenge: String,
    token: Option<String>,
    expires_at: Instant,
}

enum SignIn {
    Ready(Session),
    Otp(Option<String>),
}

#[derive(Clone)]
struct Session {
    nas: Nas,
    sid: Option<String>,
    token: String,
    media_key: String,
    catalog: CatalogAccess,
}

#[derive(Clone, Copy)]
struct CatalogAccess {
    post: bool,
    library: &'static str,
}

const CATALOG_ACCESS: [CatalogAccess; 3] = [
    CatalogAccess {
        post: true,
        library: "all",
    },
    CatalogAccess {
        post: false,
        library: "all",
    },
    CatalogAccess {
        post: false,
        library: "shared",
    },
];

impl CatalogAccess {
    fn label(self) -> String {
        format!(
            "{} library={}",
            if self.post { "POST" } else { "GET" },
            self.library
        )
    }
}

#[derive(Debug, Serialize)]
pub struct ApiError {
    message: String,
    expired: bool,
    #[serde(skip)]
    code: Option<u64>,
}

impl From<String> for ApiError {
    fn from(message: String) -> Self {
        Self {
            message,
            expired: false,
            code: None,
        }
    }
}

fn base_url(address: &str) -> Result<Url, String> {
    let mut url = Url::parse(address.trim()).map_err(|_| "请输入完整的 DSM 地址".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("请输入不含账号、参数或片段的 HTTP 或 HTTPS DSM 地址".into());
    }
    url.path_segments_mut()
        .map_err(|_| "DSM 地址无效")?
        .pop_if_empty()
        .push("");
    Ok(url)
}

fn api_path(base: &Url, path: &str) -> Result<Url, String> {
    if path.is_empty()
        || path.split('/').any(|segment| {
            segment.is_empty()
                || segment == "."
                || segment == ".."
                || !segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        })
    {
        return Err("DSM 返回了无效的接口路径".into());
    }
    base.join(&format!("webapi/{path}"))
        .map_err(|_| "DSM 接口路径无效".into())
}

fn network_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "连接群晖超时，请检查 DSM 地址及网络".into()
    } else if error.is_connect() {
        "无法连接群晖，请检查 DSM 地址、网络及 HTTPS 证书".into()
    } else {
        "无法读取群晖响应".into()
    }
}

async fn envelope(request: RequestBuilder) -> Result<Value, String> {
    let response = request.send().await.map_err(network_error)?;
    if !response.status().is_success() {
        return Err(format!("群晖返回 HTTP {}", response.status().as_u16()));
    }
    let value: Value = response
        .json()
        .await
        .map_err(|_| "群晖未返回有效的 Web API 响应，请检查 DSM 地址".to_string())?;
    if let Some(encoded) = value.as_str() {
        return serde_json::from_str(encoded).map_err(|_| "群晖返回了无效的 Web API 数据".into());
    }
    Ok(value)
}

fn result(value: Value) -> Result<Value, ApiError> {
    if value["success"] == true {
        return Ok(value.get("data").cloned().unwrap_or(Value::Null));
    }
    let code = value["error"]["code"].as_u64().unwrap_or_default();
    let expired = matches!(code, 106 | 107 | 119);
    let message = match code {
        105 => "DSM 拒绝当前会话访问此接口",
        106 | 107 | 119 => "Audio Station 会话已过期，请重新连接",
        400 => "请检查账号和密码",
        401 => "该 DSM 账号已停用",
        402 => "DSM 拒绝该账号登录",
        403 => "DSM 需要二次验证",
        404 => "验证码错误或已过期",
        _ => "群晖拒绝了此请求",
    };
    Err(ApiError {
        message: format!("{message}（{code}）"),
        expired,
        code: Some(code),
    })
}

impl Nas {
    async fn discover(login: &Login) -> Result<Self, String> {
        let base = base_url(&login.address)?;
        let cookies = Arc::new(Jar::default());
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .cookie_provider(cookies.clone())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(25))
            .danger_accept_invalid_certs(login.allow_invalid_certificate)
            .build()
            .map_err(network_error)?;
        let data = result(
            envelope(client.get(api_path(&base, "query.cgi")?).query(&[
                ("api", "SYNO.API.Info"),
                ("method", "query"),
                ("version", "1"),
                ("query", API_INFO_QUERY),
            ]))
            .await?,
        )
        .map_err(|error| error.message)?;
        let apis: HashMap<String, ApiInfo> =
            serde_json::from_value(data).map_err(|_| "无法读取群晖 Web API 列表")?;
        if [SEARCH, SONG, STREAM]
            .iter()
            .any(|api| !apis.contains_key(*api))
        {
            return Err("该 DSM 未提供 Audio Station 接口，请检查套件是否已安装并运行".into());
        }
        Ok(Self {
            base,
            client,
            cookies,
            apis: Arc::new(apis),
        })
    }

    fn has_session_cookie(&self, url: &Url) -> bool {
        self.cookies.cookies(url).is_some_and(|header| {
            header.to_str().is_ok_and(|cookies| {
                cookies.split(';').any(|cookie| {
                    cookie
                        .trim()
                        .strip_prefix("id=")
                        .is_some_and(|value| !value.is_empty())
                })
            })
        })
    }

    fn endpoint(&self, api: &str, version: u32, suffix: &str) -> Result<(Url, u32), String> {
        let info = self
            .apis
            .get(api)
            .ok_or_else(|| format!("当前 DSM 未提供接口 {api}"))?;
        let version = version.min(info.max_version);
        if version < info.min_version {
            return Err(format!("当前 DSM 的 {api} 接口版本不受支持"));
        }
        Ok((
            api_path(&self.base, &format!("{}{suffix}", info.path))?,
            version,
        ))
    }
}

async fn sign_in(nas: &Nas, login: &Login, otp_token: Option<String>) -> Result<SignIn, String> {
    let (url, version) = nas.endpoint(AUTH, 6, "")?;
    let password = otp_token.as_deref().unwrap_or(&login.password);
    let mut form = vec![
        ("api", AUTH.to_string()),
        ("version", version.to_string()),
        ("method", "login".into()),
        ("session", SESSION.into()),
        ("format", "cookie".into()),
        ("enable_syno_token", "yes".into()),
        ("account", login.account.trim().into()),
        ("passwd", password.into()),
    ];
    if let Some(otp) = login.otp.as_deref().filter(|value| !value.is_empty()) {
        if otp.len() != 6 || !otp.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err("请输入 6 位验证码".into());
        }
        form.push(("otp_code", otp.into()));
    }
    let response = envelope(
        nas.client
            .post(url.clone())
            .timeout(Duration::from_secs(30))
            .form(&form),
    )
    .await?;
    let code = response["error"]["code"].as_u64();
    if matches!(code, Some(403 | 404 | 406)) {
        let details = &response["error"]["errors"];
        if code == Some(403)
            && details["types"].as_array().is_some_and(|types| {
                !types.is_empty()
                    && !types
                        .iter()
                        .any(|entry| entry["type"] == "otp" || entry == "otp")
            })
        {
            return Err("该 DSM 账号未提供验证码方式，请在 Secure SignIn 中启用 OTP 后重试".into());
        }
        return Ok(SignIn::Otp(
            details["token"]
                .as_str()
                .filter(|token| !token.is_empty())
                .map(str::to_owned)
                .or(otp_token),
        ));
    }
    let data = result(response).map_err(|error| error.message)?;
    let sid = data["sid"]
        .as_str()
        .filter(|sid| !sid.is_empty())
        .map(str::to_owned);
    if sid.is_none() && !nas.has_session_cookie(&url) {
        return Err("DSM 登录未返回会话".into());
    }
    Ok(SignIn::Ready(Session {
        nas: nas.clone(),
        sid,
        token: data["synotoken"].as_str().unwrap_or_default().into(),
        media_key: Uuid::new_v4().simple().to_string(),
        catalog: CATALOG_ACCESS[0],
    }))
}

impl Session {
    fn request(
        &self,
        api: &str,
        version: u32,
        method: &str,
        suffix: &str,
    ) -> Result<(Url, Vec<(&'static str, String)>), String> {
        let (url, version) = self.nas.endpoint(api, version, suffix)?;
        let mut query = vec![
            ("api", api.into()),
            ("version", version.to_string()),
            ("method", method.into()),
        ];
        if let Some(sid) = &self.sid {
            query.push(("_sid", sid.clone()));
        }
        if !self.token.is_empty() {
            query.push(("SynoToken", self.token.clone()));
        }
        Ok((url, query))
    }

    async fn call(
        &self,
        api: &str,
        version: u32,
        method: &str,
        mut params: Map<String, Value>,
        mut post: bool,
    ) -> Result<Value, ApiError> {
        if method == "list" && matches!(api, SEARCH | SONG | ALBUM) {
            if params.get("library").is_some_and(|value| value == "all") {
                params.insert("library".into(), Value::from(self.catalog.library));
            }
            if api != SEARCH {
                post = self.catalog.post;
            }
        }
        let (url, mut query) = self.request(api, version, method, "")?;
        let params = params
            .iter()
            .filter(|(key, _)| {
                !matches!(
                    key.as_str(),
                    "api" | "version" | "method" | "_sid" | "SynoToken"
                )
            })
            .map(|(key, value)| {
                (
                    key.as_str(),
                    value
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| value.to_string()),
                )
            })
            .collect::<Vec<_>>();
        query.extend(params);
        let request = if post {
            self.nas.client.post(url).form(&query)
        } else {
            self.nas.client.get(url).query(&query)
        };
        result(envelope(request.timeout(Duration::from_secs(30))).await?)
    }

    async fn verify_catalog(&mut self) -> Result<(), String> {
        let mut rejected = Vec::new();
        let mut can_request_token = self.token.is_empty();
        for catalog in CATALOG_ACCESS {
            self.catalog = catalog;
            let params = Map::from_iter([
                ("limit".into(), Value::from(1)),
                ("offset".into(), Value::from(0)),
                ("library".into(), Value::from("all")),
            ]);
            let mut outcome = self
                .call(SONG, 3, "list", params.clone(), catalog.post)
                .await;
            if can_request_token && outcome.as_ref().is_err_and(|error| error.code == Some(105)) {
                can_request_token = false;
                if let Ok(data) = self.call(AUTH, 6, "token", Map::new(), false).await {
                    if let Some(token) =
                        data["synotoken"].as_str().filter(|token| !token.is_empty())
                    {
                        self.token = token.into();
                        outcome = self.call(SONG, 3, "list", params, catalog.post).await;
                    }
                }
            }
            match outcome {
                Ok(data) if data["songs"].is_array() => return Ok(()),
                Ok(_) => return Err("Audio Station 返回了无效的曲库数据".into()),
                Err(error) if error.code == Some(105) => rejected.push(catalog.label()),
                Err(error) => {
                    return Err(format!("Song.list {}：{}", catalog.label(), error.message))
                }
            }
        }
        let credential = if self.sid.is_some() { "SID" } else { "Cookie" };
        let token_status = if self.token.is_empty() {
            "未取得 SynoToken"
        } else {
            "已取得 SynoToken"
        };
        Err(format!(
            "Audio Station 拒绝 Song.list（105，{}，{}，{}）",
            credential,
            token_status,
            rejected.join(" / ")
        ))
    }
}

#[tauri::command]
pub async fn connect_synology(
    state: State<'_, Synology>,
    login: Login,
) -> Result<LoginResult, String> {
    state.connect(login).await
}

impl Synology {
    async fn connect(&self, login: Login) -> Result<LoginResult, String> {
        let pending = {
            let mut logins = self
                .pending_logins
                .lock()
                .map_err(|_| "无法读取 DSM 验证状态")?;
            logins.retain(|_, pending| pending.expires_at > Instant::now());
            if login.challenge.is_some() {
                logins.get(&login.id).cloned()
            } else {
                logins.remove(&login.id);
                None
            }
        };
        let (nas, otp_token) = if let Some(challenge) = &login.challenge {
            let base = base_url(&login.address)?;
            let pending = pending
                .filter(|pending| {
                    &pending.challenge == challenge
                        && pending.nas.base == base
                        && pending.account == login.account.trim()
                        && pending.allow_invalid_certificate == login.allow_invalid_certificate
                })
                .ok_or("DSM 验证已失效，请返回登录后重新发起验证")?;
            (pending.nas, pending.token)
        } else {
            (Nas::discover(&login).await?, None)
        };
        let mut session = match sign_in(&nas, &login, otp_token)
            .await
            .map_err(|error| format!("DSM 登录失败：{error}"))?
        {
            SignIn::Ready(session) => {
                self.pending_logins
                    .lock()
                    .map_err(|_| "无法清除 DSM 验证状态")?
                    .remove(&login.id);
                session
            }
            SignIn::Otp(token) => {
                let challenge = Uuid::new_v4().to_string();
                self.pending_logins
                    .lock()
                    .map_err(|_| "无法保存 DSM 验证状态")?
                    .insert(
                        login.id,
                        PendingLogin {
                            nas,
                            account: login.account.trim().into(),
                            allow_invalid_certificate: login.allow_invalid_certificate,
                            challenge: challenge.clone(),
                            token,
                            expires_at: Instant::now() + OTP_TIMEOUT,
                        },
                    );
                return Ok(LoginResult::Otp {
                    challenge: Some(challenge),
                    message: if login.otp.is_some() {
                        "验证码无效或已过期，请重试".into()
                    } else {
                        String::new()
                    },
                });
            }
        };
        if let Err(error) = session.verify_catalog().await {
            logout(&session).await;
            return Err(format!(
                "DSM 登录成功，但读取 Audio Station 音乐库失败：{error}"
            ));
        }
        let previous = self
            .sessions
            .lock()
            .map_err(|_| "无法保存群晖会话")?
            .insert(login.id, session);
        if let Some(previous) = previous {
            logout(&previous).await;
        }
        Ok(LoginResult::Connected)
    }
}

async fn logout(session: &Session) {
    let _ = session
        .call(
            AUTH,
            6,
            "logout",
            Map::from_iter([("session".into(), SESSION.into())]),
            false,
        )
        .await;
}

#[tauri::command]
pub async fn disconnect_synology(state: State<'_, Synology>, id: String) -> Result<(), String> {
    state
        .pending_logins
        .lock()
        .map_err(|_| "无法清除 DSM 验证状态")?
        .remove(&id);
    let session = state
        .sessions
        .lock()
        .map_err(|_| "无法移除群晖会话")?
        .remove(&id);
    if let Some(session) = session {
        logout(&session).await;
    }
    Ok(())
}

fn api_operation(operation: &str) -> Option<(&'static str, u32, &'static str, bool)> {
    Some(match operation {
        "search" => (SEARCH, 1, "list", false),
        "songs" => (SONG, 3, "list", true),
        "albums" => (ALBUM, 3, "list", true),
        "lyrics" => (LYRICS, 2, "getlyrics", false),
        "playlists" => (PLAYLIST, 3, "list", false),
        "playlist" => (PLAYLIST, 3, "getinfo", false),
        "createPlaylist" => (PLAYLIST, 2, "create", true),
        "renamePlaylist" => (PLAYLIST, 3, "rename", true),
        "deletePlaylist" => (PLAYLIST, 3, "delete", true),
        "updateSongs" => (PLAYLIST, 3, "updatesongs", true),
        _ => return None,
    })
}

#[tauri::command]
pub async fn synology_request(
    state: State<'_, Synology>,
    id: String,
    operation: String,
    params: Map<String, Value>,
) -> Result<Value, ApiError> {
    let (api, version, method, post) =
        api_operation(&operation).ok_or("不支持的 Audio Station 操作".to_string())?;
    let session = state.session(&id)?;
    let outcome = session.call(api, version, method, params, post).await;
    if outcome.as_ref().is_err_and(|error| error.expired) {
        state.expire(&id, &session.media_key);
    }
    outcome
}

impl Synology {
    fn session(&self, id: &str) -> Result<Session, ApiError> {
        self.sessions
            .lock()
            .map_err(|_| "无法获取群晖会话".to_string())?
            .get(id)
            .cloned()
            .ok_or(ApiError {
                message: "请在音源设置中连接对应的群晖 NAS".into(),
                expired: true,
                code: None,
            })
    }

    fn expire(&self, id: &str, key: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            if sessions
                .get(id)
                .is_some_and(|current| current.media_key == key)
            {
                sessions.remove(id);
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MediaKind {
    Audio,
    Transcode,
    Cover,
}

#[tauri::command]
pub async fn synology_media_url(
    state: State<'_, Synology>,
    id: String,
    song_id: String,
    kind: MediaKind,
) -> Result<String, ApiError> {
    state.media_url(&id, &song_id, kind).await
}

impl Synology {
    async fn media_url(
        &self,
        id: &str,
        song_id: &str,
        kind: MediaKind,
    ) -> Result<String, ApiError> {
        let session = self.session(id)?;
        let port = self
            .media_port
            .get_or_try_init(|| start_media_server(self.sessions.clone()))
            .await?;
        let mut url = Url::parse(&format!("http://127.0.0.1:{port}/{}", session.media_key))
            .map_err(|_| "无法构建本地媒体地址".to_string())?;
        url.query_pairs_mut()
            .append_pair("id", song_id)
            .append_pair(
                "kind",
                match kind {
                    MediaKind::Audio => "audio",
                    MediaKind::Transcode => "transcode",
                    MediaKind::Cover => "cover",
                },
            );
        Ok(url.into())
    }
}

type MediaBody = UnsyncBoxBody<Bytes, reqwest::Error>;
type Sessions = Arc<Mutex<HashMap<String, Session>>>;

async fn start_media_server(sessions: Sessions) -> Result<u16, String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .await
        .map_err(|_| "无法启动本地媒体服务")?;
    let port = listener
        .local_addr()
        .map_err(|_| "无法获取本地媒体端口")?
        .port();
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let sessions = sessions.clone();
            tokio::spawn(async move {
                let _ = hyper::server::conn::http1::Builder::new()
                    .timer(hyper_util::rt::TokioTimer::new())
                    .header_read_timeout(Duration::from_secs(10))
                    .serve_connection(
                        TokioIo::new(socket),
                        service_fn(move |request| {
                            let sessions = sessions.clone();
                            async move {
                                Ok::<_, Infallible>(
                                    serve_media(request, sessions)
                                        .await
                                        .unwrap_or_else(|status| {
                                            let mut response = Response::new(empty_body());
                                            *response.status_mut() = status;
                                            response
                                        }),
                                )
                            }
                        }),
                    )
                    .await;
            });
        }
    });
    Ok(port)
}

fn empty_body() -> MediaBody {
    Empty::new().map_err(|never| match never {}).boxed_unsync()
}

async fn serve_media(
    request: Request<Incoming>,
    sessions: Sessions,
) -> Result<Response<MediaBody>, StatusCode> {
    let head = request.method() == Method::HEAD;
    if !head && request.method() != Method::GET {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let key = request.uri().path().trim_start_matches('/');
    let (profile, session) = sessions
        .lock()
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .iter()
        .find(|(_, session)| session.media_key == key)
        .map(|(profile, session)| (profile.clone(), session.clone()))
        .ok_or(StatusCode::NOT_FOUND)?;
    let params: HashMap<_, _> = reqwest::Url::parse("http://localhost")
        .map(|mut url| {
            url.set_query(request.uri().query());
            url.query_pairs().into_owned().collect()
        })
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let song_id = params
        .get("id")
        .filter(|id| !id.is_empty())
        .ok_or(StatusCode::BAD_REQUEST)?;
    let (api, version, method, suffix) = match params.get("kind").map(String::as_str) {
        Some("audio") => (STREAM, 2, "stream", ""),
        Some("transcode") => (STREAM, 2, "transcode", "/0.mp3"),
        Some("cover") => (COVER, 1, "getsongcover", ""),
        _ => return Err(StatusCode::BAD_REQUEST),
    };
    let (url, mut query) = session
        .request(api, version, method, suffix)
        .map_err(|_| StatusCode::NOT_FOUND)?;
    query.push(("id", song_id.clone()));
    if method == "transcode" {
        query.push(("format", "mp3".into()));
    }
    if api == COVER {
        query.push(("library", session.catalog.library.into()));
    }
    let mut upstream = session
        .nas
        .client
        .request(request.method().clone(), url)
        .query(&query)
        .header(header::ACCEPT_ENCODING, "identity");
    if let Some(range) = request.headers().get(header::RANGE) {
        upstream = upstream.header(header::RANGE, range);
    }
    let upstream = upstream.send().await.map_err(|_| StatusCode::BAD_GATEWAY)?;
    let status = upstream.status();
    let mime = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if mime.starts_with("application/json")
        || mime.starts_with("text/plain")
        || status == StatusCode::UNAUTHORIZED
    {
        let expired = status == StatusCode::UNAUTHORIZED
            || upstream.json::<Value>().await.ok().is_some_and(|data| {
                matches!(data["error"]["code"].as_u64(), Some(106 | 107 | 119))
            });
        if expired {
            if let Ok(mut sessions) = sessions.lock() {
                if sessions
                    .get(&profile)
                    .is_some_and(|current| current.media_key == session.media_key)
                {
                    sessions.remove(&profile);
                }
            }
            return Err(StatusCode::UNAUTHORIZED);
        }
        return Err(StatusCode::BAD_GATEWAY);
    }
    let mut response = Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    for name in [header::CONTENT_RANGE, header::ACCEPT_RANGES] {
        if let Some(value) = upstream.headers().get(&name) {
            response = response.header(name, value);
        }
    }
    if status == StatusCode::RANGE_NOT_SATISFIABLE {
        return response
            .body(empty_body())
            .map_err(|_| StatusCode::BAD_GATEWAY);
    }
    if !status.is_success() {
        return Err(StatusCode::BAD_GATEWAY);
    }
    if let Some(value) = upstream.headers().get(header::CONTENT_LENGTH) {
        response = response.header(header::CONTENT_LENGTH, value);
    }
    let mime = if api == COVER {
        let mime = mime.split(';').next().unwrap_or_default();
        if !matches!(
            mime,
            "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "image/bmp"
        ) {
            return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
        }
        mime
    } else if mime.starts_with("audio/") {
        mime
    } else if mime.is_empty() || mime.starts_with("application/octet-stream") {
        if method == "transcode" {
            "audio/mpeg"
        } else {
            "application/octet-stream"
        }
    } else {
        return Err(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    };
    let response = response.header(header::CONTENT_TYPE, mime);
    let body = if head {
        empty_body()
    } else {
        StreamBody::new(stream::unfold(upstream, |mut upstream| async {
            upstream
                .chunk()
                .await
                .transpose()
                .map(|chunk| (chunk.map(Frame::data), upstream))
        }))
        .boxed_unsync()
    };
    response.body(body).map_err(|_| StatusCode::BAD_GATEWAY)
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::Full;
    use serde_json::json;

    async fn fixture() -> String {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), service_fn(reply))
                        .await;
                });
            }
        });
        format!("http://{address}/dsm")
    }

    async fn reply(request: Request<Incoming>) -> Result<Response<Full<Bytes>>, Infallible> {
        let (parts, body) = request.into_parts();
        let mut url = Url::parse("http://localhost").unwrap();
        let form = body.collect().await.unwrap().to_bytes();
        url.set_query(if parts.method == Method::POST {
            Some(std::str::from_utf8(&form).unwrap())
        } else {
            parts.uri.query()
        });
        let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
        let param = |name: &str| params.get(name).map(String::as_str).unwrap_or("");
        assert!(parts.uri.path().starts_with("/dsm/webapi/"));
        let cookie = parts
            .headers
            .get(header::COOKIE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        let mut set_cookie = None;
        let response = match (param("api"), param("method")) {
            ("SYNO.API.Info", "query") => json!({"success":true,"data":{
                (AUTH):{"path":"entry.cgi","minVersion":1,"maxVersion":7},
                (SEARCH):{"path":"AudioStation/search.cgi","minVersion":1,"maxVersion":1},
                (SONG):{"path":"AudioStation/song.cgi","minVersion":1,"maxVersion":3},
                (PLAYLIST):{"path":"AudioStation/playlist.cgi","minVersion":1,"maxVersion":3},
                (STREAM):{"path":"AudioStation/stream.cgi","minVersion":1,"maxVersion":2}
            }}),
            (AUTH, "login") => {
                assert_eq!(parts.method, Method::POST);
                assert_eq!(param("format"), "cookie");
                assert_eq!(param("enable_syno_token"), "yes");
                if param("session") != "audiostation" {
                    return Ok(Response::builder()
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Full::new(Bytes::from_static(
                            br#"{"success":false,"error":{"code":105}}"#,
                        )))
                        .unwrap());
                }
                match (param("passwd"), param("otp_code")) {
                    ("first-password", "") => {
                        set_cookie = Some("otp_context=first; Path=/dsm/webapi; HttpOnly");
                        json!({"success":false,"error":{"code":403,"errors":{"token":"otp-challenge","types":[{"type":"otp"}]}}})
                    }
                    ("otp-challenge", "123456") => json!({"success":false,"error":{"code":404}}),
                    ("otp-challenge", "246810") if cookie.contains("otp_context=first") => {
                        set_cookie = Some("id=private-sid-one; Path=/dsm/webapi; HttpOnly");
                        json!({"success":true,"data":{"sid":"private-sid-one","synotoken":"private-token"}})
                    }
                    ("otp-challenge", "246810") | ("auth-denied-password", _) => {
                        json!({"success":false,"error":{"code":105}})
                    }
                    ("second-password", "") => {
                        assert!(cookie.is_empty());
                        json!({"success":true,"data":{"sid":"private-sid-two"}})
                    }
                    ("cookie-only-password", "") => {
                        set_cookie = Some("id=cookie-only; Path=/dsm/webapi; HttpOnly");
                        json!({"success":true,"data":{}})
                    }
                    ("library-denied-password", "") => {
                        json!({"success":true,"data":{"sid":"library-denied"}})
                    }
                    _ => panic!("unexpected login payload"),
                }
            }
            (AUTH, "logout") => {
                assert_eq!(param("session"), SESSION);
                assert!(param("_sid") == "library-denied" || cookie.contains("id=private-sid-one"));
                json!({"success":true})
            }
            (AUTH, "token") => {
                assert_eq!(parts.method, Method::GET);
                if cookie.contains("id=cookie-only") {
                    json!({"success":true,"data":{"synotoken":"recovered-token"}})
                } else {
                    json!({"success":false,"error":{"code":103}})
                }
            }
            (SONG, "list") => {
                let standard = parts.method == Method::POST && param("library") == "all";
                let otp = cookie.contains("id=private-sid-one")
                    && param("_sid") == "private-sid-one"
                    && param("SynoToken") == "private-token";
                let cookie_only = cookie.contains("id=cookie-only")
                    && param("_sid").is_empty()
                    && param("SynoToken") == "recovered-token";
                let shared = cookie.is_empty()
                    && param("_sid") == "private-sid-two"
                    && parts.method == Method::GET
                    && param("library") == "shared";
                if (standard && (otp || cookie_only)) || shared {
                    json!({"success":true,"data":{"songs":[]}})
                } else {
                    json!({"success":false,"error":{"code":105}})
                }
            }
            (SEARCH, "list") => {
                assert_eq!(parts.method, Method::GET);
                assert_eq!(param("library"), "shared");
                assert_eq!(param("_sid"), "private-sid-two");
                assert_eq!(param("keyword"), "Blue Train");
                json!({"success":true,"data":{"songs":[]}})
            }
            (PLAYLIST, "updatesongs") => {
                assert_eq!(parts.method, Method::POST);
                assert!(cookie.contains("id=private-sid-one"));
                assert_eq!(param("_sid"), "private-sid-one");
                assert_eq!(param("SynoToken"), "private-token");
                assert_eq!(param("id"), "playlist_personal_normal/19");
                assert_eq!(param("offset"), "-1");
                assert_eq!(param("songs"), "music_1");
                json!({"success":true})
            }
            (STREAM, "stream") if param("id") == "expired" => {
                json!({"error":{"code":119},"success":false})
            }
            (STREAM, "stream") => {
                assert_eq!(param("id"), "music_1");
                assert!(cookie.contains("id=private-sid-one"));
                assert_eq!(param("_sid"), "private-sid-one");
                assert_eq!(param("SynoToken"), "private-token");
                assert_eq!(parts.headers[header::RANGE], "bytes=0-3");
                return Ok(Response::builder()
                    .status(206)
                    .header(header::CONTENT_TYPE, "audio/mpeg")
                    .header(header::CONTENT_LENGTH, 4)
                    .header(header::CONTENT_RANGE, "bytes 0-3/8")
                    .body(Full::new(Bytes::from_static(b"test")))
                    .unwrap());
            }
            _ => panic!("unexpected DSM API"),
        };
        let mut reply = Response::builder().header(header::CONTENT_TYPE, "application/json");
        if let Some(cookie) = set_cookie {
            reply = reply.header(header::SET_COOKIE, cookie);
        }
        Ok(reply
            .body(Full::new(Bytes::from(response.to_string())))
            .unwrap())
    }

    #[test]
    fn discovers_apis_handles_otp_and_keeps_media_sessions_isolated() {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let address = fixture().await;
                let sources = Synology::default();
                let make_login =
                    |id: &str, password: &str, otp: Option<&str>, challenge: Option<String>| {
                        Login {
                            id: id.into(),
                            address: address.clone(),
                            account: "tester".into(),
                            password: password.into(),
                            otp: otp.map(str::to_owned),
                            challenge,
                            allow_invalid_certificate: false,
                        }
                    };
                let LoginResult::Otp { challenge, .. } = sources
                    .connect(make_login("first", "first-password", None, None))
                    .await
                    .unwrap()
                else {
                    panic!("expected OTP challenge");
                };
                assert_ne!(challenge.as_deref(), Some("otp-challenge"));
                assert!(sources.session("first").is_err());
                let LoginResult::Otp { challenge, message } = sources
                    .connect(make_login(
                        "first",
                        "first-password",
                        Some("123456"),
                        challenge,
                    ))
                    .await
                    .unwrap()
                else {
                    panic!("expected OTP retry");
                };
                assert!(message.contains("验证码无效"));
                assert!(matches!(
                    sources
                        .connect(make_login(
                            "first",
                            "first-password",
                            Some("246810"),
                            challenge
                        ))
                        .await
                        .unwrap(),
                    LoginResult::Connected
                ));
                assert!(matches!(
                    sources
                        .connect(make_login("second", "second-password", None, None))
                        .await
                        .unwrap(),
                    LoginResult::Connected
                ));
                let shared = sources.session("second").unwrap();
                assert!(!shared.catalog.post);
                assert_eq!(shared.catalog.library, "shared");
                let (api, version, method, post) = api_operation("search").unwrap();
                shared
                    .call(
                        api,
                        version,
                        method,
                        Map::from_iter([
                            ("library".into(), json!("all")),
                            ("keyword".into(), json!("Blue Train")),
                        ]),
                        post,
                    )
                    .await
                    .unwrap();
                assert!(matches!(
                    sources
                        .connect(make_login(
                            "cookie-only",
                            "cookie-only-password",
                            None,
                            None
                        ))
                        .await
                        .unwrap(),
                    LoginResult::Connected
                ));

                let (api, version, method, post) = api_operation("updateSongs").unwrap();
                sources
                    .session("first")
                    .unwrap()
                    .call(
                        api,
                        version,
                        method,
                        Map::from_iter([
                            ("id".into(), json!("playlist_personal_normal/19")),
                            ("offset".into(), json!(-1)),
                            ("songs".into(), json!("music_1")),
                        ]),
                        post,
                    )
                    .await
                    .unwrap();

                let media = sources
                    .media_url("first", "music_1", MediaKind::Audio)
                    .await
                    .unwrap();
                assert!(!media.contains("private-"));
                let response = Client::builder()
                    .no_proxy()
                    .build()
                    .unwrap()
                    .get(&media)
                    .header(header::RANGE, "bytes=0-3")
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
                assert_eq!(response.headers()[header::CONTENT_RANGE], "bytes 0-3/8");
                assert_eq!(response.bytes().await.unwrap(), "test");

                let expired = sources
                    .media_url("first", "expired", MediaKind::Audio)
                    .await
                    .unwrap();
                assert_eq!(
                    Client::new().get(expired).send().await.unwrap().status(),
                    StatusCode::UNAUTHORIZED
                );
                assert!(sources.session("first").is_err());
                assert!(sources.session("second").is_ok());

                let Err(error) = sources
                    .connect(make_login(
                        "auth-denied",
                        "auth-denied-password",
                        None,
                        None,
                    ))
                    .await
                else {
                    panic!("expected DSM auth error");
                };
                assert!(error.starts_with("DSM 登录失败"));
                assert!(error.contains("105"));

                let Err(error) = sources
                    .connect(make_login(
                        "library-denied",
                        "library-denied-password",
                        None,
                        None,
                    ))
                    .await
                else {
                    panic!("expected Audio Station access error");
                };
                assert!(error.starts_with("DSM 登录成功，但读取 Audio Station 音乐库失败"));
                assert!(error.contains("Song.list"));
                assert!(error.contains("GET library=shared"));
                assert!(error.contains("105"));
                assert!(sources.session("library-denied").is_err());
            });
    }

    #[test]
    fn accepts_api_paths_only_beneath_the_configured_dsm_root() {
        let base = base_url("https://nas.example.com/dsm").unwrap();
        assert_eq!(
            api_path(&base, "AudioStation/stream.cgi/0.mp3")
                .unwrap()
                .path(),
            "/dsm/webapi/AudioStation/stream.cgi/0.mp3"
        );
        for invalid in [
            "../entry.cgi",
            "%2e%2e/entry.cgi",
            "/foreign.cgi",
            "https://other.example/entry.cgi",
        ] {
            assert!(api_path(&base, invalid).is_err());
        }
    }
}
