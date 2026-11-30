//! User-owned disposable addresses. All interfaces share these ownership, quota, expiry
//! and domain checks; route reservations are enforced atomically by database triggers.
use std::{collections::HashMap, sync::LazyLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use crate::{app::AppState, error::ApiError, util::{now, normalize_domain, random_token, Address}};

pub const CAPABILITY: &str = "urn:unomail:params:jmap:masked-email";
static CREATIONS: LazyLock<parking_lot::Mutex<HashMap<i64,(i64,u32)>>> = LazyLock::new(Default::default);

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Config { pub enabled: bool, pub default_limit: i64, pub disabled_domains: Vec<String> }
impl Default for Config { fn default() -> Self { Self { enabled:true, default_limit:100, disabled_domains:vec![] } } }
pub async fn config(app: &AppState) -> Result<Config,ApiError> {
    let raw = crate::db::get_setting(&app.db,"masked_email.config").await?;
    raw.map(|s| serde_json::from_str(&s)).transpose().map(|c| c.unwrap_or_default()).map_err(|e| ApiError::Internal(e.into()))
}
#[derive(Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Policy { pub max_masks: Option<i64>, pub extra_domains: Vec<String> }
pub async fn policy(app: &AppState, account: i64) -> Result<Policy,ApiError> {
    let row: Option<(Option<i64>,String)> = sqlx::query_as("SELECT max_masks,extra_domains FROM masked_account_policy WHERE account_id=?").bind(account).fetch_optional(&app.db).await?;
    Ok(row.map(|(max_masks,domains)| Policy {max_masks,extra_domains:serde_json::from_str(&domains).unwrap_or_default()}).unwrap_or_default())
}
#[derive(Clone, Serialize, sqlx::FromRow)]
pub struct Mask {
    pub id:i64, pub account_id:i64, pub domain_id:i64, pub email:String, pub description:String,
    pub for_domain:String, pub integration_url:String, pub enabled:bool, pub created_at:i64,
    pub expires_at:Option<i64>, pub created_by:String, pub updated_at:i64,
}
impl Mask {
    pub fn view(&self) -> Value {
        let mut v = serde_json::to_value(self).unwrap();
        v["status"] = json!(if self.expires_at.is_some_and(|t|t<=now()) {"expired"} else if self.enabled {"active"} else {"disabled"});
        v
    }
}
pub async fn list(app:&AppState,account:i64) -> Result<Vec<Mask>,ApiError> {
    Ok(sqlx::query_as("SELECT * FROM masked_addresses WHERE account_id=? ORDER BY id DESC").bind(account).fetch_all(&app.db).await?)
}
pub async fn get(app:&AppState,account:i64,id:i64) -> Result<Mask,ApiError> {
    sqlx::query_as("SELECT * FROM masked_addresses WHERE id=? AND account_id=?").bind(id).bind(account).fetch_optional(&app.db).await?.ok_or(ApiError::NotFound)
}
pub async fn domains(app:&AppState,account:i64) -> Result<Vec<String>,ApiError> {
    let primary: String = sqlx::query_scalar("SELECT d.name FROM accounts a JOIN domains d ON d.id=a.domain_id WHERE a.id=?").bind(account).fetch_optional(&app.db).await?.ok_or(ApiError::NotFound)?;
    let mut permitted = policy(app,account).await?.extra_domains;
    permitted.push(primary);
    let config = config(app).await?;
    let hosted: Vec<String> = sqlx::query_scalar("SELECT name FROM domains WHERE enabled=1 ORDER BY name").fetch_all(&app.db).await?;
    Ok(hosted.into_iter().filter(|d| permitted.contains(d) && !config.disabled_domains.contains(d)).collect())
}
pub async fn info(app:&AppState,account:i64) -> Result<Value,ApiError> {
    let cfg=config(app).await?;
    let limit=policy(app,account).await?.max_masks.unwrap_or(cfg.default_limit);
    let used:i64=sqlx::query_scalar("SELECT COUNT(*) FROM masked_addresses WHERE account_id=?").bind(account).fetch_one(&app.db).await?;
    Ok(json!({"limit":limit,"used":used,"domains":domains(app,account).await?,"creation_enabled":cfg.enabled && limit>0}))
}
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Create { pub description:String, pub for_domain:String, pub integration_url:String, pub prefix:String, pub local_part:String, pub domain:Option<String>, pub expires_at:Option<i64>, pub enabled:bool }
impl Default for Create{fn default()->Self{Self{description:String::new(),for_domain:String::new(),integration_url:String::new(),prefix:String::new(),local_part:String::new(),domain:None,expires_at:None,enabled:true}}}
/// True for a local part a client may choose outright: a case-sensitive dot-atom of
/// letters, digits, dots, hyphens and underscores. `+` is excluded because it is the
/// subaddress separator, so a mask containing it could never be reached.
fn valid_local_part(s:&str)->bool{
    !s.is_empty() && s.len()<=64
        && !s.starts_with('.') && !s.ends_with('.') && !s.contains("..")
        && s.bytes().all(|b|b.is_ascii_alphanumeric()||matches!(b,b'.'|b'_'|b'-'))
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Update { pub description:Option<String>,pub for_domain:Option<String>,pub integration_url:Option<String>,pub enabled:Option<bool> }
/// One batch request: up to 20 masks sharing a metadata set, either `count` server-generated
/// tokens (`mode:"auto"`) or client-chosen local parts pasted one per line (`mode:"manual"`).
#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Batch { pub mode:String, pub count:u32, pub length:u32, pub local_parts:String, pub description:String, pub for_domain:String, pub integration_url:String, pub domain:Option<String>, pub expires_at:Option<i64>, pub enabled:bool }
impl Default for Batch{fn default()->Self{Self{mode:String::new(),count:0,length:0,local_parts:String::new(),description:String::new(),for_domain:String::new(),integration_url:String::new(),domain:None,expires_at:None,enabled:true}}}
/// Per-address results of a batch: `failed` holds the offending input and why it was not created.
#[derive(Default)]
pub struct BatchOutcome { pub created:Vec<Mask>, pub failed:Vec<(String,ApiError)> }
/// The largest batch one request may create; it must leave hourly slots for single creations.
pub const MAX_BATCH:u32=20;

fn clean(s:&str,max:usize) -> Result<String,ApiError> {
    if s.chars().count()>max || s.chars().any(char::is_control) {return Err(ApiError::bad("invalid or overlong mask metadata"));} Ok(s.trim().into())
}
fn website(s:&str) -> Result<String,ApiError> {
    if s.trim().is_empty() {return Ok(String::new());}
    let input=if s.contains("://") {s.trim().to_owned()} else {format!("https://{}",s.trim())};
    let url=reqwest::Url::parse(&input).map_err(|_|ApiError::bad("invalid website domain"))?;
    if !matches!(url.scheme(),"https"|"http") || !url.username().is_empty() || url.password().is_some() {return Err(ApiError::bad("invalid website domain"));}
    url.host_str().and_then(normalize_domain).ok_or_else(||ApiError::bad("invalid website domain"))
}
fn link(s:&str) -> Result<String,ApiError> {
    if s.is_empty() {return Ok(String::new());}
    crate::summary_cards::extract::safe_url(s).filter(|u|u.starts_with("https://")).ok_or_else(||ApiError::bad("integration URL must be HTTPS without credentials"))
}
/// Takes `n` hourly creation slots at once; the whole request is refused when fewer than
/// `n` remain, so a batch never lands partially because of the rate limit.
fn admit_batch(account:i64,n:u32) -> Result<(),ApiError> {
    let mut entries=CREATIONS.lock(); let t=now();
    entries.retain(|_,(start,_)| t-*start<3600);
    let e=entries.entry(account).or_insert((t,0));
    if e.1+n>30 {return Err(ApiError::RateLimited);} e.1+=n; Ok(())
}
fn admit(account:i64) -> Result<(),ApiError> {admit_batch(account,1)}
/// Returns slots taken by `admit_batch` when the batch they guarded did not commit.
fn release_batch(account:i64,n:u32) {
    if n==0 {return;}
    if let Some(e)=CREATIONS.lock().get_mut(&account) {e.1=e.1.saturating_sub(n);}
}
fn release(account:i64) {release_batch(account,1)}
pub async fn create(app:&AppState,account:i64,mut input:Create,by:&str) -> Result<Mask,ApiError> {
    let cfg=config(app).await?;
    if !cfg.enabled {return Err(ApiError::bad("creation of masked addresses is disabled"));}
    if input.prefix.len()>37 || (!input.prefix.is_empty() && !valid_local_part(&input.prefix)) {return Err(ApiError::bad("prefix must be at most 37 characters: letters, digits, dots, hyphens or underscores, with no leading, trailing or double dot"));}
    // A manual local part replaces the generated suffix entirely and is mutually exclusive
    // with `prefix`, which legacy clients (JMAP, CLI) still send.
    if !input.local_part.is_empty() {
        if !input.prefix.is_empty() {return Err(ApiError::bad("prefix and local_part are mutually exclusive"));}
        if !valid_local_part(&input.local_part) {return Err(ApiError::bad("local part must be 1 to 64 letters, digits, dots, hyphens or underscores, with no leading, trailing or double dot"));}
    }
    if input.expires_at.is_some_and(|t|t<=now() || t>253402300799) {return Err(ApiError::bad("expiration must be a future UTC date"));}
    let description=clean(&input.description,200)?; let for_domain=website(&input.for_domain)?; let url=link(&input.integration_url)?;
    let allowed=domains(app,account).await?;
    let domain=match input.domain.take() {Some(d)=>normalize_domain(&d).ok_or_else(||ApiError::bad("invalid mask domain"))?,None=>allowed.first().cloned().ok_or_else(||ApiError::bad("no domains are available for masks"))?};
    if !allowed.contains(&domain) {return Err(ApiError::bad("mask domain is not allowed for this account"));}
    admit(account)?;
    let created=insert(app,account,input,by,domain,description,for_domain,url).await;
    if created.is_err() {release(account);}
    get(app,account,created?).await
}

/// Creates up to [`MAX_BATCH`] masks sharing one metadata set in a single write transaction.
/// Capacity shortages (mailbox quota, hourly rate) reject the whole batch before anything is
/// written; data problems (charset, duplicates, reservation conflicts) are reported per item
/// while the rest of the batch commits. Server generation is used for `mode:"auto"`.
pub async fn create_batch(app:&AppState,account:i64,input:Batch,by:&str) -> Result<BatchOutcome,ApiError> {
    let cfg=config(app).await?;
    if !cfg.enabled {return Err(ApiError::bad("creation of masked addresses is disabled"));}
    let (auto_count,token_len)=match input.mode.as_str() {
        "auto"=>{
            if !input.local_parts.is_empty() {return Err(ApiError::bad("mode and local_parts are mutually exclusive"));}
            if input.count==0 || input.count>MAX_BATCH {return Err(ApiError::bad(format!("a batch must create between 1 and {MAX_BATCH} masked addresses")));}
            let length=if input.length==0 {26} else {input.length};
            if !(16..=64).contains(&length) {return Err(ApiError::bad("token length must be between 16 and 64"));}
            (input.count as usize,length as usize)
        }
        "manual"=>{
            if input.count!=0 {return Err(ApiError::bad("mode and count are mutually exclusive"));}
            (0,0)
        }
        _=>return Err(ApiError::bad("mode must be auto or manual")),
    };
    if input.expires_at.is_some_and(|t|t<=now() || t>253402300799) {return Err(ApiError::bad("expiration must be a future UTC date"));}
    let description=clean(&input.description,200)?; let for_domain=website(&input.for_domain)?; let url=link(&input.integration_url)?;
    let allowed=domains(app,account).await?;
    let domain=match input.domain {Some(d)=>normalize_domain(&d).ok_or_else(||ApiError::bad("invalid mask domain"))?,None=>allowed.first().cloned().ok_or_else(||ApiError::bad("no domains are available for masks"))?};
    if !allowed.contains(&domain) {return Err(ApiError::bad("mask domain is not allowed for this account"));}
    // Parse the items up front: `(input, reason)` where a reason marks an item that must not
    // be created. Manual inputs are one per line, trimmed; later duplicates fail as such and
    // the cap applies to the pasted lines, mirroring the client's pre-submit check.
    let mut items:Vec<(String,Option<&'static str>)>=Vec::new();
    if auto_count>0 {
        for _ in 0..auto_count {items.push((String::new(),None));}
    } else {
        let mut seen=std::collections::HashSet::new();
        for line in input.local_parts.split('\n') {
            let s=line.trim();
            if s.is_empty() {continue;}
            if items.len()>=MAX_BATCH as usize {return Err(ApiError::bad(format!("a batch must create at most {MAX_BATCH} masked addresses")));}
            let reason=if !seen.insert(s.to_owned()) {Some("duplicate in this batch")}
                else if !valid_local_part(s) {Some("local part must be 1 to 64 letters, digits, dots, hyphens or underscores, with no leading, trailing or double dot")}
                else {None};
            items.push((s.to_owned(),reason));
        }
        if items.is_empty() {return Err(ApiError::bad("provide at least one address per line"));}
    }
    let pending=items.iter().filter(|(_,reason)|reason.is_none()).count() as u32;
    admit_batch(account,pending)?;
    let outcome=allocate_batch(app,account,&domain,&description,&for_domain,&url,input.enabled,input.expires_at,&items,token_len,by).await;
    if outcome.is_err() {release_batch(account,pending);}
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn allocate_batch(app:&AppState,account:i64,domain:&str,description:&str,for_domain:&str,url:&str,enabled:bool,expires_at:Option<i64>,items:&[(String,Option<&'static str>)],token_len:usize,by:&str) -> Result<BatchOutcome,ApiError> {
    let mut outcome=BatchOutcome{created:Vec::new(),failed:items.iter().filter_map(|(input,reason)|reason.map(|m|(input.clone(),ApiError::bad(m)))).collect()};
    // Acquire the SQLite write lock before reading quota; concurrent batches cannot exceed it.
    let mut tx=app.db.begin().await?;
    sqlx::query("INSERT INTO masked_account_policy(account_id) VALUES(?) ON CONFLICT(account_id) DO UPDATE SET account_id=excluded.account_id").bind(account).execute(&mut *tx).await?;
    // Recheck mutable administrator policy under the same write lock as allocation.
    let raw:Option<String>=sqlx::query_scalar("SELECT value FROM settings WHERE key='masked_email.config'").fetch_optional(&mut *tx).await?;
    let cfg:Config=raw.map(|s|serde_json::from_str(&s)).transpose().map_err(anyhow::Error::from)?.unwrap_or_default();
    if !cfg.enabled || cfg.disabled_domains.iter().any(|d| d==domain){return Err(ApiError::bad("creation of masked addresses in this domain is disabled"));}
    let limit:Option<i64>=sqlx::query_scalar("SELECT max_masks FROM masked_account_policy WHERE account_id=?").bind(account).fetch_one(&mut *tx).await?;
    let count:i64=sqlx::query_scalar("SELECT COUNT(*) FROM masked_addresses WHERE account_id=?").bind(account).fetch_one(&mut *tx).await?;
    let room=limit.unwrap_or(cfg.default_limit)-count;
    let wanted=items.iter().filter(|(_,reason)|reason.is_none()).count() as i64;
    if wanted>room {return Err(ApiError::Conflict(format!("a batch of {wanted} would exceed the masked address quota (used {count} of {})",limit.unwrap_or(cfg.default_limit))));}
    let domain_id:i64=sqlx::query_scalar("SELECT d.id FROM domains d JOIN accounts a ON a.id=? WHERE d.name=? AND d.enabled=1 AND (d.id=a.domain_id OR d.name IN (SELECT value FROM json_each((SELECT extra_domains FROM masked_account_policy WHERE account_id=a.id))))").bind(account).bind(domain).fetch_optional(&mut *tx).await?.ok_or_else(||ApiError::bad("mask domain is not allowed for this account"))?;
    for (input,reason) in items {
        if reason.is_some() {continue;}
        let manual=if input.is_empty() {None} else {Some(input.clone())};
        match insert_one(&mut tx,account,domain_id,domain,manual,token_len,"",enabled,expires_at,description,for_domain,url,by).await {
            Ok(id)=>{let m:Mask=sqlx::query_as("SELECT * FROM masked_addresses WHERE id=?").bind(id).fetch_one(&mut *tx).await?;outcome.created.push(m);}
            // Per-address data problems do not abort the batch; anything else does.
            Err(e @ (ApiError::Conflict(_)|ApiError::BadRequest(_)))=>outcome.failed.push((input.clone(),e)),
            Err(e)=>return Err(e),
        }
    }
    tx.commit().await?;
    Ok(outcome)
}
#[allow(clippy::too_many_arguments)]
async fn insert(app:&AppState,account:i64,input:Create,by:&str,domain:String,description:String,for_domain:String,url:String) -> Result<i64,ApiError> {
    // Acquire the SQLite write lock before reading quota; concurrent requests cannot exceed it.
    let mut tx=app.db.begin().await?;
    sqlx::query("INSERT INTO masked_account_policy(account_id) VALUES(?) ON CONFLICT(account_id) DO UPDATE SET account_id=excluded.account_id").bind(account).execute(&mut *tx).await?;
    // Recheck mutable administrator policy under the same write lock as allocation.
    let raw:Option<String>=sqlx::query_scalar("SELECT value FROM settings WHERE key='masked_email.config'").fetch_optional(&mut *tx).await?;
    let cfg:Config=raw.map(|s|serde_json::from_str(&s)).transpose().map_err(anyhow::Error::from)?.unwrap_or_default();
    if !cfg.enabled || cfg.disabled_domains.contains(&domain){return Err(ApiError::bad("creation of masked addresses in this domain is disabled"));}
    let limit:Option<i64>=sqlx::query_scalar("SELECT max_masks FROM masked_account_policy WHERE account_id=?").bind(account).fetch_one(&mut *tx).await?;
    let count:i64=sqlx::query_scalar("SELECT COUNT(*) FROM masked_addresses WHERE account_id=?").bind(account).fetch_one(&mut *tx).await?;
    if count>=limit.unwrap_or(cfg.default_limit) {return Err(ApiError::Conflict("masked address quota reached".into()));}
    let domain_id:i64=sqlx::query_scalar("SELECT d.id FROM domains d JOIN accounts a ON a.id=? WHERE d.name=? AND d.enabled=1 AND (d.id=a.domain_id OR d.name IN (SELECT value FROM json_each((SELECT extra_domains FROM masked_account_policy WHERE account_id=a.id))))").bind(account).bind(&domain).fetch_optional(&mut *tx).await?.ok_or_else(||ApiError::bad("mask domain is not allowed for this account"))?;
    let manual=(!input.local_part.is_empty()).then_some(input.local_part);
    let id=insert_one(&mut tx,account,domain_id,&domain,manual,26,&input.prefix,input.enabled,input.expires_at,&description,&for_domain,&url,by).await?;
    tx.commit().await?;
    Ok(id)
}

/// Allocates one address inside an open write transaction: a client-chosen local part when
/// `manual` is set, otherwise `prefix` plus a `token_len`-character random token. A manual
/// part gets exactly one attempt (a conflict is a hard 409); a generated one retries five
/// times. The reservation check rides the write lock the caller already holds, so a
/// concurrent creation cannot slip a conflicting address in between check and insert.
#[allow(clippy::too_many_arguments)]
async fn insert_one(tx:&mut sqlx::Transaction<'_,sqlx::Sqlite>,account:i64,domain_id:i64,domain:&str,manual:Option<String>,token_len:usize,prefix:&str,enabled:bool,expires_at:Option<i64>,description:&str,for_domain:&str,url:&str,by:&str) -> Result<i64,ApiError> {
    let mut email=String::new();
    let attempts=if manual.is_some() {1} else {5};
    for _ in 0..attempts {
        email=match &manual {
            Some(local)=>format!("{local}@{domain}"),
            None=>{
                // token_len base32 characters of CSPRNG entropy, 5 bits each.
                let bytes=crate::util::random_bytes_vec((token_len*5).div_ceil(8));
                let token:String=(0..token_len).map(|group|{let mut v=0u32;for bit in 0..5{let n=group*5+bit;v=(v<<1)|((bytes[n/8]>>(7-n%8))&1) as u32;}b"abcdefghijklmnopqrstuvwxyz234567"[v as usize] as char}).collect();
                format!("{}{}{token}@{domain}",prefix,if prefix.is_empty(){""}else{"_"})
            }
        };
        if email.split('@').next().unwrap().len()>64 {return Err(ApiError::bad("prefix is too long"));}
        let exists:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM address_reservations WHERE email=?)").bind(&email).fetch_one(&mut **tx).await?;
        if !exists {break;} email.clear();
    }
    if email.is_empty() {return Err(ApiError::Conflict(if manual.is_some() {"address already reserved".into()} else {"could not allocate a masked address".into()}));}
    let id=sqlx::query("INSERT INTO masked_addresses(account_id,domain_id,email,description,for_domain,integration_url,enabled,created_at,expires_at,created_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
        .bind(account).bind(domain_id).bind(&email).bind(description).bind(for_domain).bind(url).bind(enabled).bind(now()).bind(expires_at).bind(clean(by,100)?).bind(now()).execute(&mut **tx).await?.last_insert_rowid();
    record(tx,account,id,"created").await?;
    Ok(id)
}
async fn record(tx:&mut sqlx::Transaction<'_,sqlx::Sqlite>,account:i64,id:i64,change:&str)->Result<(),sqlx::Error>{
    sqlx::query("INSERT INTO masked_changes(account_id,kind,item_id,change) VALUES(?,'masked',?,?)").bind(account).bind(id).bind(change).execute(&mut **tx).await?; Ok(())
}
pub async fn update(app:&AppState,account:i64,id:i64,input:Update)->Result<Mask,ApiError>{
    let current=get(app,account,id).await?;
    if input.enabled==Some(true) && current.expires_at.is_some_and(|t|t<=now()) {return Err(ApiError::bad("an expired mask cannot be re-enabled"));}
    let description=input.description.map(|s|clean(&s,200)).transpose()?;
    let for_domain=input.for_domain.map(|s|website(&s)).transpose()?;
    let url=input.integration_url.map(|s|link(&s)).transpose()?;
    // Read the policy before the write transaction: a SELECT inside it holds a shared lock,
    // and concurrent updates then deadlock upgrading to write locks (SQLITE_BUSY).
    if input.enabled==Some(true) && policy(app,account).await?.max_masks==Some(0) {return Err(ApiError::bad("masked addresses are disabled for this mailbox"));}
    let mut tx=app.db.begin().await?;
    sqlx::query("UPDATE masked_addresses SET description=COALESCE(?,description),for_domain=COALESCE(?,for_domain),integration_url=COALESCE(?,integration_url),enabled=COALESCE(?,enabled),updated_at=? WHERE id=? AND account_id=?")
        .bind(description).bind(for_domain).bind(url).bind(input.enabled).bind(now()).bind(id).bind(account).execute(&mut *tx).await?;
    record(&mut tx,account,id,"updated").await?; tx.commit().await?; get(app,account,id).await
}
pub async fn destroy(app:&AppState,account:i64,id:i64)->Result<(),ApiError>{
    let mut tx=app.db.begin().await?;
    let deleted=sqlx::query("DELETE FROM masked_addresses WHERE id=? AND account_id=?").bind(id).bind(account).execute(&mut *tx).await?.rows_affected();
    if deleted==0 {return Err(ApiError::NotFound);}
    record(&mut tx,account,id,"destroyed").await?; tx.commit().await?; Ok(())
}
/// Disables every live mask of a mailbox when an administrator switches the feature off.
/// Rows, addresses and reservations stay untouched, so nothing is reassigned and old mail remains.
pub async fn disable_all(app:&AppState,account:i64)->Result<(),ApiError>{
    let mut tx=app.db.begin().await?;
    let rows:Vec<(i64,i64)>=sqlx::query_as("UPDATE masked_addresses SET enabled=0,updated_at=? WHERE account_id=? AND enabled=1 RETURNING id,account_id").bind(now()).bind(account).fetch_all(&mut *tx).await?;
    for (id,owner) in rows{record(&mut tx,owner,id,"updated").await?;}
    tx.commit().await?;Ok(())
}

/// None: not a mask; Some(None): reserved but inactive/deleted; Some(owner): live mask.
/// Plus tags resolve to the same mask and inherit its denial, never to catch-all.
pub async fn resolve(app:&crate::app::App,address:&Address)->sqlx::Result<Option<Option<i64>>>{
    let email=address.without_tag().exact_string();
    let reserved:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM address_reservations WHERE email=? AND kind='masked')").bind(&email).fetch_one(&app.db).await?;
    if !reserved {return Ok(None);}
    let owner=sqlx::query_scalar("SELECT m.account_id FROM masked_addresses m JOIN accounts a ON a.id=m.account_id JOIN domains d ON d.id=m.domain_id WHERE m.email=? AND m.enabled=1 AND (m.expires_at IS NULL OR m.expires_at>?) AND a.enabled=1 AND d.enabled=1")
        .bind(email).bind(now()).fetch_optional(&app.db).await?;
    Ok(Some(owner))
}
pub async fn owned(app:&crate::app::App,account:i64,address:&Address)->sqlx::Result<Option<bool>> {
    // Sending from tagged variants is not permitted: a mask's exact address is its identity.
    Ok(resolve(app,address).await?.map(|owner|owner==Some(account) && address.exact_local()==address.without_tag().exact_local()))
}
pub async fn delivery_addresses(app:&crate::app::App,account:i64,message:i64)->sqlx::Result<Vec<String>>{
    sqlx::query_scalar("SELECT x.email FROM message_mask_delivery x JOIN messages m ON m.id=x.message_id WHERE m.id=? AND m.account_id=? ORDER BY x.email").bind(message).bind(account).fetch_all(&app.db).await
}

pub async fn token_create(app:&AppState,account:i64,name:&str,expires:i64)->Result<Value,ApiError>{
    let name=clean(name,100)?;
    if name.is_empty() || expires<=now() || expires>now()+366*86400 {return Err(ApiError::bad("provide a name and an expiration within one year"));}
    let mut tx=app.db.begin().await?;
    sqlx::query("INSERT INTO masked_account_policy(account_id) VALUES(?) ON CONFLICT(account_id) DO UPDATE SET account_id=excluded.account_id").bind(account).execute(&mut *tx).await?;
    let count:i64=sqlx::query_scalar("SELECT COUNT(*) FROM masked_integration_tokens WHERE account_id=? AND expires_at>?").bind(account).bind(now()).fetch_one(&mut *tx).await?;
    if count>=10 {return Err(ApiError::bad("at most ten active mask integration tokens"));}
    let token=format!("um_mask_{}",random_token());
    let id=sqlx::query("INSERT INTO masked_integration_tokens(account_id,token_hash,name,created_at,expires_at) VALUES(?,?,?,?,?)")
        .bind(account).bind(crate::util::sha256_hex(token.as_bytes())).bind(&name).bind(now()).bind(expires).execute(&mut *tx).await?.last_insert_rowid();
    tx.commit().await?; Ok(json!({"id":id,"name":name,"token":token,"expires_at":expires}))
}

pub async fn expire(app:&AppState)->Result<(),ApiError>{
    let mut tx=app.db.begin().await?;
    let rows:Vec<(i64,i64)>=sqlx::query_as("UPDATE masked_addresses SET enabled=0,updated_at=? WHERE enabled=1 AND expires_at<=? RETURNING id,account_id").bind(now()).bind(now()).fetch_all(&mut *tx).await?;
    for (id,account) in rows{record(&mut tx,account,id,"updated").await?;}
    tx.commit().await?;Ok(())
}
pub async fn run(app:AppState){
    loop{
        let _=expire(&app).await;
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
    }
}
