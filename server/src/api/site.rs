//! What the web client shows before anyone signs in: the site name and the footer line.
//!
//! Both are public on purpose: the sign-in page and the browser tab show them with no session,
//! and so does the offline copy of the application. Nothing else from the server settings is
//! exposed here.

use axum::{Json, extract::State};
use serde_json::{Value, json};

use super::JsonResult;
use crate::app::AppState;

/// The site name and footer (public).
pub async fn info(State(state): State<AppState>) -> JsonResult<Value> {
    let runtime = state.rt();
    Ok(Json(json!({ "name": runtime.site_name.clone(), "footer": runtime.footer_text.clone() })))
}
