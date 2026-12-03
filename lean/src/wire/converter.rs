//! The converter on core: `ConverterCtx` on core's state (the data and temp
//! folders, the tools, the footage guard every folder goes through, log
//! lines), the runtime started with its recovery, the bridge behind
//! `POST /api/converter/invoke/:name` and `/api/converter/events`, and what
//! index.js does with every job snapshot: Activity's line for the job
//! (mirrorConverterJob), the space saved and the stats' job mark (ops).

use super::Server;
use crate::converter::ctx::ConverterCtx;
use crate::converter::ipc::Bridge;
use crate::converter::runtime::{Converter, RuntimeOptions};
use crate::converter::service::ClipCounts;
use crate::core::db::{JobUpdate, NewJob, NewNotification};
use crate::core::http::{error_json, ApiRaw, Res};
use crate::core::{Ctx as CoreCtx, HttpError, Reply};
use axum::body::Body;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};

/// index.js CONVERTER_ACTIVE and encoderStats.js RUNNING
pub const ACTIVE: [&str; 10] = ["discovering", "waiting", "staging", "encoding", "writing-telemetry", "verifying", "copying", "replacing", "paused", "paused_network"];
pub const RUNNING: [&str; 8] = ["discovering", "waiting", "staging", "encoding", "writing-telemetry", "verifying", "copying", "replacing"];
/// index.js MAX_EVENT_CLIENTS
const MAX_STREAMS: usize = 200;

pub struct Conv {
    host: crate::converter::host::Host,
    pub runtime: Arc<Converter>,
    pub bridge: Arc<Bridge>,
    /// convertStats.js: the heartbeat's conversion speed per device
    pub convert_stats: crate::converter::stats::ConvertStats,
    streams: Mutex<usize>,
    /// the jobs the converter knows: id -> state
    pub jobs: Mutex<HashMap<String, String>>,
    /// index.js converterJobs: each job's latest snapshot, slim (slimJob: its counts without its clips)
    snaps: Mutex<HashMap<String, Value>>,
    /// index.js converterListed: the jobs from before the start were listed
    listed: std::sync::atomic::AtomicBool,
    /// the jobs whose folder is in no vehicle, said once each
    unmatched: Mutex<std::collections::HashSet<String>>,
    /// jobId -> the revision of the newest live snapshot taken in, each job under its own lock.
    /// A job's lock is held while its snapshot is mirrored, so an older snapshot delivered late
    /// (the delayed one, after the urgent one of the job's end) is dropped instead of reopening
    /// the finished row; the map itself is locked only to find a job's lock, so one job's
    /// Activity write never waits on another's.
    revs: Mutex<HashMap<String, JobRev>>,
}

/// a job's live-snapshot lock: the revision of its newest snapshot taken in
type JobRev = Arc<Mutex<Option<i64>>>;

/// The lock of job `id`'s live snapshots (made on its first)
fn job_rev(revs: &Mutex<HashMap<String, JobRev>>, id: &str) -> JobRev {
    revs.lock().unwrap_or_else(|p| p.into_inner()).entry(id.to_string()).or_default().clone()
}

pub struct CoreConverter {
    srv: Weak<Server>,
    state: Arc<crate::core::AppState>,
}

impl Conv {
    /// converterHost stop(): the lifecycle's beforeQuit
    pub fn stop(&self) {
        if let Some(p) = self.bridge.previews() { p.shutdown(); }
        self.host.stop();
    }
    /// a conversion runs now (encoderStats.js RUNNING)
    pub fn running(&self) -> bool {
        self.jobs.lock().unwrap().values().any(|st| RUNNING.contains(&st.as_str()))
    }
    /// index.js keepExternal for Clear jobs: the conversions still under way (CONVERTER_ACTIVE)
    pub fn active_external(&self) -> Vec<String> {
        self.jobs.lock().unwrap().iter().filter(|(_, st)| ACTIVE.contains(&st.as_str())).map(|(id, _)| format!("converter:{id}")).collect()
    }
    /// index.js busyPaths: the clips of active jobs in hand (`processing`), as absolute paths
    pub fn busy_paths(&self) -> Vec<String> {
        let ids: Vec<String> = self.jobs.lock().unwrap().iter().filter(|(_, st)| ACTIVE.contains(&st.as_str())).map(|(id, _)| id.clone()).collect();
        let mut out = Vec::new();
        for id in ids {
            let Ok(job) = self.runtime.service.get(&id) else { continue };
            let root = job["config"]["sourceRoot"].as_str().unwrap_or("").to_string();
            for it in job["items"].as_array().into_iter().flatten() {
                if it["state"] == "processing" {
                    if let Some(rel) = it["relativePath"].as_str() {
                        out.push(std::path::Path::new(&root).join(rel).to_string_lossy().into_owned());
                    }
                }
            }
        }
        out
    }
}

impl ConverterCtx for CoreConverter {
    fn data_path(&self) -> PathBuf {
        // (index.js dataDir: the job store, the converted index, automatic conversion)
        self.state.config.data.join("converter")
    }
    fn temp_path(&self) -> PathBuf {
        // index.js: path.join(DATA, 'converter-temp'), the container's own
        self.state.config.data.join("converter-temp")
    }
    fn ffmpeg_path(&self) -> String {
        self.state.config.ffmpeg.clone()
    }
    fn ffprobe_path(&self) -> String {
        self.state.config.ffprobe.clone()
    }
    fn resolve_path(&self, path: &str, must_exist: bool) -> Option<String> {
        // index.js allowed: createRealGuard(allowedRoots: the vehicles' folders (an SMB one only
        // inside FOOTAGE_ROOT) and the output folders, deny DATA, APP_ROOT, RUN_DIR and the system's)
        let s = self.srv.upgrade()?;
        let cfg = &self.state.config;
        let mut roots: Vec<PathBuf> = s
            .app()
            .vehicles
            .roots()
            .into_iter()
            .filter(|(root, within)| {
                let Ok(real) = std::fs::canonicalize(root) else { return false };
                within.iter().filter_map(|w| std::fs::canonicalize(w).ok()).any(|h| real.starts_with(&h))
            })
            .map(|(root, _)| root)
            .collect();
        roots.push(cfg.converted_dir());
        roots.extend(cfg.extra_roots.iter().map(PathBuf::from));
        let mut deny = vec![cfg.data.clone(), cfg.app_root.clone(), cfg.run_dir.clone()];
        deny.extend(["/proc", "/sys", "/dev", "/etc", "/root", "/run", "/boot"].map(PathBuf::from));
        let guard = crate::viewer::studio::Guard { roots, deny };
        guard.resolve_with(path, must_exist).map(|p| p.to_string_lossy().into_owned())
    }
    fn clip_converted(&self, output_path: &str) {
        // our in-place output is never hashed as an arrival (arrivalChecksums.converted); the
        // viewer's previews and filmstrips of that clip are made again when asked
        if let Some(a) = self.srv.upgrade().and_then(|s| s.arrival().cloned()) {
            a.clip_converted(output_path);
        }
        self.state.announce("inventory");
    }
    fn log_error(&self, line: &str) {
        self.state.logger.scope("converter").error(line);
    }
    fn log_info(&self, line: &str) {
        self.state.logger.scope("converter").info(line);
    }
}

/// The Recycle Bin, for an original a replace left beside its converted copy
/// (converter/leftovers.rs case c, footage/bin.rs adopt_original).
struct OriginalsBin {
    srv: std::sync::Weak<Server>,
}

impl crate::converter::leftovers::OriginalsBin for OriginalsBin {
    fn adopt_original(&self, backup: &std::path::Path, original: &std::path::Path, dev: u64, ino: u64) -> Result<String, String> {
        let s = self.srv.upgrade().ok_or("the server is stopping")?;
        crate::footage::bin::adopt_original(s.app(), backup, original, dev, ino)
    }
    fn holds(&self, original: &std::path::Path) -> bool {
        self.srv.upgrade().is_some_and(|s| crate::footage::bin::holds_original(s.app(), original))
    }
}

fn counts(s: &Value) -> (u64, u64, u64) {
    if let (Some(c), true) = (s.get("itemCounts").filter(|c| c.is_object()), s["items"].as_array().is_none_or(|a| a.is_empty())) {
        let n = |k: &str| c[k].as_u64().unwrap_or(0);
        return (n("converted"), n("skipped"), n("failed"));
    }
    clip_counts(s["items"].as_array().into_iter().flatten())
}

/// (converted, skipped, failed) of a job's clips
fn clip_counts<'a>(items: impl Iterator<Item = &'a Value>) -> (u64, u64, u64) {
    let (mut ok, mut skipped, mut failed) = (0, 0, 0);
    for it in items {
        if it["kind"] != "video" {
            continue;
        }
        match it["state"].as_str() {
            Some("completed") if it["eligibleVideo"] != json!(false) => ok += 1,
            Some("skipped") => skipped += 1,
            Some("failed") => failed += 1,
            _ => {}
        }
    }
    (ok, skipped, failed)
}

/// encoderStats.js jobProgress
pub fn job_progress(s: &Value) -> (f64, f64) {
    let saved = s["counters"]["savedBytes"].as_f64().unwrap_or(0.0);
    if let (Some(p), true) = (s["progressClips"].as_u64(), s["items"].as_array().is_none_or(|a| a.is_empty())) {
        return (p as f64, saved);
    }
    (counts(s).0 as f64, saved)
}

/// What a job freed on its vehicle's share so far, as (clips, bytes): a copy to another folder
/// (outputMode "separate") leaves the originals there, so it frees nothing.
fn freed(s: &Value) -> (f64, f64) {
    if s["config"]["outputMode"] == "separate" {
        return (0.0, 0.0);
    }
    job_progress(s)
}

/// The vehicle a job's sourceRoot is in (the converter keeps the real path, so a vehicle whose
/// folder is a symlink is found by its real folder too). It runs in each job snapshot, under the
/// job's own lock: it never waits long on a share, and asks no share that is not healthy
/// (vehicle_in_quick). Err: the vehicles could not be read, or a share that may hold it has not
/// answered yet (the job's savings are kept and its vehicle looked up again).
pub fn try_vehicle_of(srv: &Server, src: &str) -> Result<Option<crate::footage::vehicles::Vehicle>, String> {
    if src.is_empty() {
        return Ok(None);
    }
    let vehicles = &srv.app().vehicles;
    let list = vehicles.try_list().map_err(|e| e.to_string())?;
    crate::footage::vehicles::vehicle_in_quick(list, std::path::Path::new(src), |v| vehicles.share(&v.id).is_none_or(|s| s.is_healthy()))
}

fn vehicle_of(srv: &Server, src: &str) -> Option<crate::footage::vehicles::Vehicle> {
    try_vehicle_of(srv, src).ok().flatten()
}

/// index.js slimJob: a job as kept, its counts without its clip list
fn slim(s: &Value) -> Value {
    let Some(m) = s.as_object() else { return s.clone() };
    let items = s["items"].as_array().filter(|a| !a.is_empty());
    // (the fields but the clip list, in their order)
    let mut out: Map<String, Value> = m.iter().map(|(k, v)| (k.clone(), if k == "items" && items.is_some() { json!([]) } else { v.clone() })).collect();
    if let Some(items) = items {
        let (kept, waiting, in_use) = crate::converter::service::kept_and_waiting(items);
        slim_counts(&mut out, ClipCounts { videos: clip_counts(items.iter()), kept, waiting, in_use });
    }
    Value::Object(out)
}

/// slim(snap.to_value()), the clips not copied
fn slim_snap(snap: &crate::converter::service::Snap) -> Value {
    let mut out = snap.head().clone();
    out.insert("items".into(), json!([]));
    if !snap.is_empty() {
        // (each clip's tally was found when the clip was made: no field of every clip read again)
        slim_counts(&mut out, snap.clip_counts());
    }
    Value::Object(out)
}

/// the counts slim keeps of a job's clips (counts and job_progress of the full job)
fn slim_counts(out: &mut Map<String, Value>, counts: ClipCounts) {
    let ClipCounts { videos: (converted, skipped, failed), kept, waiting, in_use } = counts;
    out.insert("itemCounts".into(), json!({ "converted": converted, "skipped": skipped, "failed": failed }));
    out.insert("progressClips".into(), json!(converted as f64));
    if !kept.is_empty() { out.insert("itemKeptCounts".into(), json!(kept)); }
    if in_use > 0 { out.insert("itemInUseCount".into(), json!(in_use)); }
    if waiting > 0 { out.insert("itemFolderWaitCount".into(), json!(waiting)); }
}

/// What index.js does with each job snapshot: the savings and the stats' job mark (ops), and,
/// for a live snapshot (not a job listed at the start), its Activity line (mirrorConverterJob).
/// A live snapshot is handed slimmed: what each of these reads of it is the same (slim keeps
/// the counts of the clips).
fn on_snapshot(srv: &Server, conv: &Conv, s: &Value, live: bool) {
    let Some(id) = s["id"].as_str() else { return };
    let src = s["config"]["sourceRoot"].as_str().unwrap_or("");
    // (looked up before the job's lock is taken: it may wait on a share for a moment)
    let found = try_vehicle_of(srv, src);
    // (a job's live snapshots one at a time, the newest wins: the service can deliver an older
    // one after a newer one; each job by itself)
    let rev = job_rev(&conv.revs, id);
    let mut last = rev.lock().unwrap_or_else(|p| p.into_inner());
    // A summary listed at startup can arrive after a live snapshot of the same revision.
    // Keep the live reasons and never reopen an older accounting mark.
    if !take_newer(&mut last, s, live) {
        return;
    }
    let st = s["state"].as_str().unwrap_or("");
    conv.jobs.lock().unwrap().insert(id.to_string(), st.to_string());
    if live && !src.is_empty() && matches!(found, Ok(None)) && conv.unmatched.lock().unwrap().insert(id.to_string()) {
        srv.state.logger.scope("converter").warn(format!("Conversion {id}: its folder {src} is in no vehicle, so its space saved is not counted"));
    }
    let vehicle_unread = found.is_err();
    let v = found.ok().flatten();
    if let Some(ops) = srv.ops() {
        let (clips, saved) = freed(s);
        let running = RUNNING.contains(&st);
        ops.job_snapshot(&crate::ops::JobSnapshot {
            id: id.to_string(),
            running,
            vehicle_id: v.as_ref().map(|v| v.id.clone()),
            saved_bytes: saved,
            clips,
            source_root: src.to_string(),
            vehicle_unread,
            // a job that does not run now saved what it did by its last change (a job listed at the start)
            at_ms: if running { None } else { s["updatedAt"].as_i64().filter(|t| *t > 0) },
        });
    }
    if live {
        mirror(srv, s, id, st, src, v.as_ref());
    }
    conv.snaps.lock().unwrap().insert(id.to_string(), slim(s));
}

/// Whether live snapshot `s` of a job is not older than its newest taken in, `last` (kept as the newest)
fn take_newer(last: &mut Option<i64>, s: &Value, live: bool) -> bool {
    let Some(r) = s["revision"].as_i64() else { return live || last.is_none() };
    if last.is_some_and(|last| last > r || (!live && last == r)) {
        return false;
    }
    *last = Some(r);
    true
}

/// index.js settleConversionRows: once the converter has listed its jobs, a conversion's
/// Activity row still "running" for a job it no longer runs gets the job's real end, or
/// "interrupted" when the converter no longer has the job; rows of jobs under way stay.
pub fn settle(srv: &Server, conv: &Conv) -> usize {
    if !conv.listed.load(std::sync::atomic::Ordering::SeqCst) {
        return 0;
    }
    let state = &srv.state;
    let mut n = 0;
    let rows = match state.db.jobs(500, None) {
        Ok(r) => r,
        Err(e) => {
            // (settled on a later call)
            state.logger.scope("converter").warn(format!("Conversion rows were not settled: {e}"));
            return 0;
        }
    };
    for row in rows {
        let Some(ext) = row.external_id.as_deref().filter(|e| e.starts_with("converter:")) else { continue };
        if row.kind != "conversion" || row.status != "running" {
            continue;
        }
        let id = &ext["converter:".len()..];
        let source = |s: &Value| s["config"]["sourceRoot"].as_str().unwrap_or("").to_string();
        // (the vehicle looked up before the job's lock is taken: it may wait on a share for a moment)
        let looked = conv.snaps.lock().unwrap().get(id).filter(|s| !ACTIVE.contains(&s["state"].as_str().unwrap_or(""))).map(source);
        let v = looked.as_deref().and_then(|src| vehicle_of(srv, src));
        // (not between a live snapshot of this job's checks and its mirror)
        let rev = job_rev(&conv.revs, id);
        let _live = rev.lock().unwrap_or_else(|p| p.into_inner());
        let snap = conv.snaps.lock().unwrap().get(id).cloned();
        match snap {
            Some(s) if ACTIVE.contains(&s["state"].as_str().unwrap_or("")) => continue,
            Some(s) => {
                // Only a still-running Activity row needs its final detail after a restart.
                // The cached summary has no clip reasons. Use the manifest if it is available.
                let s = conv.runtime.service.get_snap(id).map(|snap| slim_snap(&snap)).unwrap_or(s);
                let st = s["state"].as_str().unwrap_or("").to_string();
                if ACTIVE.contains(&st.as_str()) { continue; }
                let src = source(&s);
                if looked.as_deref() != Some(src.as_str()) {
                    // (its snapshot came since the vehicle was looked up: settled on a later call)
                    continue;
                }
                mirror(srv, &s, id, &st, &src, v.as_ref());
            }
            None => {
                let detail = format!("{}the converter no longer has this job", row.detail.as_deref().filter(|d| !d.is_empty()).map(|d| format!("{d} · ")).unwrap_or_default());
                if let Err(e) = state.jobs.finish(row.id, Some("interrupted"), Some(detail), None) {
                    state.logger.scope("converter").warn(format!("The Activity row of conversion {id} was not settled: {e}"));
                    continue;
                }
            }
        }
        n += 1;
    }
    if n > 0 {
        state.log.info(format!("Jobs: {n} conversion row(s) the converter no longer runs were settled"));
    }
    n
}

/// Keep reason counts alongside the original Activity detail so each UI can format it.
fn activity_result(s: &Value, previous: &Value, energy: Option<Value>) -> Value {
    let mut result = previous.as_object().cloned().unwrap_or_default();
    result.remove("itemKeptCounts");
    result.remove("itemFolderWaitCount");
    result.remove("itemInUseCount");
    if let Some(items) = s["items"].as_array().filter(|a| !a.is_empty()) {
        let (kept, waiting, in_use) = crate::converter::service::kept_and_waiting(items);
        if in_use > 0 { result.insert("itemInUseCount".into(), json!(in_use)); }
        if !kept.is_empty() { result.insert("itemKeptCounts".into(), json!(kept)); }
        if waiting > 0 { result.insert("itemFolderWaitCount".into(), json!(waiting)); }
    } else {
        for k in ["itemKeptCounts", "itemFolderWaitCount", "itemInUseCount"] {
            if let Some(v) = s.get(k) { result.insert(k.into(), v.clone()); }
        }
    }
    if let Some(e) = energy { result.insert("energy".into(), e); }
    if result.is_empty() { Value::Null } else { Value::Object(result) }
}

#[cfg(test)]
#[test]
fn run_summary_activity_keeps_folder_waits_and_originals_distinct() {
    let snapshot = json!({"items":[
        {"kind":"asset","state":"skipped","resultCode":"asset-retained"},
        {"kind":"video","state":"skipped","resultCode":"already-converted"},
        {"kind":"video","state":"skipped","resultCode":"auto-deferred"},
        {"kind":"video","state":"completed","resultCode":"converted"},
        {"kind":"video","state":"completed","resultCode":"no-savings","eligibleVideo":false},
        {"kind":"video","state":"skipped","resultCode":"too-short"},
        {"kind":"video","state":"skipped","resultCode":"folder-not-writable"},
        {"kind":"video","state":"failed","resultCode":"encode-failed"}
    ],"counters":{"savedBytes":123}});
    assert_eq!(counts(&snapshot), (1, 4, 1));
    let energy = json!({"wh": 14});
    let result = activity_result(&snapshot, &Value::Null, Some(energy.clone()));
    assert_eq!(result, json!({"itemKeptCounts":{"too-short":1,"no-savings":1}, "itemFolderWaitCount":1, "energy":energy}));
    let mut resumed = snapshot;
    resumed["items"][6]["resultCode"] = json!("already-converted");
    assert_eq!(counts(&resumed), (1, 4, 1));
    assert_eq!(activity_result(&resumed, &result, None), json!({"itemKeptCounts":{"too-short":1,"no-savings":1}, "energy":energy}));
    let older = json!({"items":[], "itemCounts":{"converted":1,"skipped":8,"failed":0}});
    assert_eq!(activity_result(&older, &Value::Null, None), Value::Null);
    assert_eq!(activity_result(&older, &result, None), json!({"energy":energy}));
}

/// index.js mirrorConverterJob: the job's line in Activity (jobs), its end, a notification for failed clips.
fn mirror(srv: &Server, s: &Value, id: &str, st: &str, src: &str, v: Option<&crate::footage::vehicles::Vehicle>) {
    let state = &srv.state;
    let external = format!("converter:{id}");
    let (ok, skipped, failed) = counts(s);
    let saved = s["counters"]["savedBytes"].as_f64().unwrap_or(0.0);
    let detail = format!("{ok} converted, {skipped} skipped, {failed} failed{}", if saved > 0.0 { format!(" · {} saved", crate::footage::bin::format_bytes(saved)) } else { String::new() });
    let terminal = !ACTIVE.contains(&st);
    // (the Activity row is kept on the next snapshot when the database fails now; never a second row)
    let failed_row = |what: &str, e: crate::core::db::DbError| state.logger.scope("converter").warn(format!("The Activity row of conversion {id} was not {what}: {e}"));
    let mut job = match state.db.job_by_external(&external) {
        Ok(j) => j,
        Err(e) => return failed_row("read", e),
    };
    if job.is_none() && terminal {
        match state.db.job_cleared(&external) {
            Ok(true) => return,
            Ok(false) => {}
            Err(e) => return failed_row("read", e),
        }
    }
    if job.is_none() {
        let codec = s["config"]["codec"].as_str().unwrap_or("");
        let label = match codec {
            "h265" => "H.265".to_string(),
            "av1" => "AV1".to_string(),
            c => c.to_uppercase(),
        };
        let part = s["config"]["part"].as_f64().filter(|p| *p > 1.0).map(|p| format!(" (part {p})")).unwrap_or_default();
        let title = format!("Convert {} to {label}{part}", v.map_or(src.to_string(), |v| v.name.clone()));
        if let Err(e) = state.jobs.start(NewJob { kind: "conversion".into(), vehicle_id: v.map(|v| v.id.clone()), title, detail: None, external_id: Some(external.clone()) }) {
            return failed_row("made", e);
        }
        job = match state.db.job_by_external(&external) {
            Ok(j) => j,
            Err(e) => return failed_row("read", e),
        };
    }
    let Some(job) = job else { return };
    if terminal && job.status == "running" {
        let status = if failed > 0 || st == "failed" { "failed" } else if st == "cancelled" { "cancelled" } else { "done" };
        let energy = srv.ops().map(|o| o.job_energy(id)).filter(|e| !e.is_null());
        let result = activity_result(s, &job.result, energy);
        if let Err(e) = state.jobs.finish(job.id, Some(status), Some(detail), (result != job.result).then_some(result)) {
            return failed_row("finished", e);
        }
        if failed > 0 {
            let raised = state.notes.raise(NewNotification {
                kind: "conversion".into(),
                level: Some("warning".into()),
                vehicle_id: v.map(|v| v.id.clone()),
                title: format!("{failed} clip(s) could not be converted"),
                message: Some("The originals were kept. Open the Encoder tab for details and Retry failed.".into()),
                dedupe_key: Some(format!("conversion-failed:{id}")),
            });
            if let Err(e) = raised {
                state.logger.scope("converter").warn(format!("The notification of conversion {id}'s failed clips was not kept: {e}"));
            }
        } else if status == "done" {
            // (a Retry failed that converted every clip: the warning of the run before is over.
            // A retry that failed as a whole or was cancelled left its clips unconverted, so the
            // warning stays.)
            if let Err(e) = state.notes.resolve(&format!("conversion-failed:{id}")) {
                state.logger.scope("converter").warn(format!("The notification of conversion {id}'s failed clips was not resolved: {e}"));
            }
        }
    } else if !terminal && job.status != "running" {
        // (the same job running again, after Retry failed: its row is under way once more, and
        // its next end is told again)
        let line = format!("{st}: {detail}");
        if let Err(e) = state.jobs.update(job.id, JobUpdate { status: Some("running".into()), detail: Some(line), result: Some(activity_result(s, &job.result, None)), reopen: true, ..Default::default() }) {
            failed_row("reopened", e);
        }
    } else if !terminal {
        let line = format!("{st}: {detail}");
        let result = activity_result(s, &job.result, None);
        let changed_result = (result != job.result).then_some(result);
        if job.detail.as_ref() != Some(&line) || changed_result.is_some() {
            if let Err(e) = state.jobs.update(job.id, JobUpdate { detail: Some(line), result: changed_result, ..Default::default() }) {
                failed_row("updated", e);
            }
        }
    }
}

/// The benchmark's power meter (index.js powerMeter: ops' account of the energy).
struct OpsMeter {
    srv: Weak<Server>,
    tokens: Mutex<(u64, HashMap<u64, crate::ops::MeterToken>)>,
}

impl crate::converter::benchmark::PowerMeter for OpsMeter {
    fn start(&self) -> Result<Value, String> {
        let ops = self.srv.upgrade().and_then(|s| s.ops().cloned()).ok_or("no stats")?;
        let t = ops.meter_start();
        let mut g = self.tokens.lock().unwrap();
        g.0 += 1;
        let id = g.0;
        g.1.insert(id, t);
        Ok(json!(id))
    }
    fn stop(&self, token: &Value) -> Result<Option<Value>, String> {
        let ops = self.srv.upgrade().and_then(|s| s.ops().cloned()).ok_or("no stats")?;
        let Some(t) = token.as_u64().and_then(|id| self.tokens.lock().unwrap().1.remove(&id)) else { return Ok(None) };
        Ok(ops.meter_stop(t).map(|(wh, avg_w)| json!({ "wh": wh, "avgW": avg_w })))
    }
}

/// The converter as converterHost.js starts it, on its own thread (open, then start with its
/// recovery, up to 5 attempts 2 s apart); until it is up, its routes answer as Node does while
/// the converter starts. Then the bridge (with devices, automatic conversion, the benchmark),
/// the snapshots to Activity and ops, the conversion speed samples, and the jobs listed.
pub fn spawn(srv: &Arc<Server>) {
    let s = srv.clone();
    std::thread::Builder::new()
        .name("converter-start".into())
        .spawn(move || {
            let st = s.state.clone();
            let ctx = Arc::new(CoreConverter { srv: Arc::downgrade(&s), state: st.clone() });
            let temp = ctx.temp_path();
            let _ = std::fs::create_dir_all(&temp);
            let temp = std::fs::canonicalize(&temp).unwrap_or(temp);
            // index.js: dataDir path.join(DATA, 'converter') (the job store, the converted
            // index, automatic conversion's state), tempDir path.join(DATA, 'converter-temp')
            let data = st.config.data.join("converter");
            let _ = std::fs::create_dir_all(&data);
            let data = std::fs::canonicalize(&data).unwrap_or(data);
            let meter: Arc<dyn crate::converter::benchmark::PowerMeter> = Arc::new(OpsMeter { srv: Arc::downgrade(&s), tokens: Mutex::new((0, HashMap::new())) });
            let open = || {
                let mut o = RuntimeOptions::new(data.clone(), temp.clone(), &st.config.ffmpeg, &st.config.ffprobe);
                // the Sentry USB checksum record of the original, before it is replaced in place
                o.before_replace_original = s.arrival().map(|a| a.before_replace_fn());
                // clips Sentry USB is still copying are held back (sentryUsb.holds)
                let w = Arc::downgrade(&s);
                // and clips of a recording protected in Footage are never converted
                o.hold_discovered = Some(Arc::new(move |_config: &Value, discovered: &Value| {
                    let path = discovered["sourcePath"].as_str().unwrap_or("");
                    w.upgrade().is_some_and(|srv| super::arrival::holds(&srv, path) || protected_clip(&srv, path))
                }));
                let w = Arc::downgrade(&s);
                o.swap_gate = Some(Arc::new(move |item: &Value, f: &mut dyn FnMut()| {
                    let path = item["sourcePath"].as_str().unwrap_or("");
                    let srv = w.upgrade();
                    let vid = srv.as_ref().and_then(|srv| {
                        crate::footage::vehicles::vehicle_root_or_unknown(srv.app().vehicles.list(), std::path::Path::new(path), |_| true).ok().flatten().map(|(v, _)| v.id)
                    });
                    match (&srv, vid) {
                        (Some(srv), Some(vid)) => {
                            let gate = srv.app().footage.protect_gate(&vid);
                            let _shared = gate.read().unwrap_or_else(|e| e.into_inner());
                            f()
                        }
                        _ => f(),
                    }
                }));
                o.power_meter = Some(meter.clone());
                o.originals_bin = Some(Arc::new(OriginalsBin { srv: Arc::downgrade(&s) }));
                o.is_cheap_now = Some(cheap_now(st.db.clone(), st.logger.scope("converter")));
                o.too_hot = Some(Arc::new(CpuHeat::from_env()).hook());
                o.nodes = s.nodes().map(|n| {
                    let remote: Arc<dyn crate::nodes::lanes::RemoteNodes> = Arc::new(n.nodes.clone());
                    Arc::new(crate::converter::service::lanes::FromNodes(remote)) as Arc<dyn crate::converter::service::lanes::NodeLanes>
                });
                Converter::open(o)
            };
            let host = crate::converter::host::Host::default();
            let runtime = match host.start(&open, &*ctx, 5, std::time::Duration::from_secs(2)) {
                Ok(r) => r,
                Err(e) => {
                    st.logger.scope("converter").error(format!("Converter did not start: {e}"));
                    return;
                }
            };
            let caps = crate::converter::ipc::capabilities(&runtime.staging.capabilities());
            let bridge = Bridge::new(Arc::new(runtime.service.clone()), ctx.clone(), caps);
            bridge.mount_runtime(&runtime);
            match super::converter_preview::mount(&s, &runtime, ctx, &bridge) {
                Ok(p) => bridge.mount_previews(p),
                Err(e) => st.logger.scope("converter").error(format!("Previews did not start: {e}")),
            }
            // (the conversion speed notes: best effort, each failure logged; a failed read is not written over)
            let (get_db, set_db) = (st.db.clone(), st.db.clone());
            let (get_log, set_log) = (st.logger.scope("converter"), st.logger.scope("converter"));
            let mut stats = crate::converter::stats::ConvertStats::new(
                Some(Arc::new(move |k: &str| {
                    get_db.get(k).map_err(|e| {
                        get_log.warn(format!("Conversion speed notes ({k}) could not be read: {e}"));
                        e.to_string()
                    })
                })),
                Some(Arc::new(move |k: &str, v: &Value| {
                    if let Err(e) = set_db.set(k, v) {
                        set_log.warn(format!("Conversion speed notes ({k}) were not kept: {e}"));
                    }
                })),
            );
            stats.cpu_name = Arc::new(crate::ops::diag::cpu_model);
            let conv = Arc::new(Conv {
                host,
                runtime,
                bridge,
                convert_stats: stats,
                streams: Mutex::new(0),
                jobs: Mutex::new(HashMap::new()),
                snaps: Mutex::new(HashMap::new()),
                listed: std::sync::atomic::AtomicBool::new(false),
                unmatched: Mutex::new(Default::default()),
                revs: Mutex::new(HashMap::new()),
            });
            let (w, c) = (Arc::downgrade(&s), Arc::downgrade(&conv));
            conv.runtime.service.subscribe(Arc::new(move |event: &crate::converter::service::Event| {
                let (Some(srv), Some(conv)) = (w.upgrade(), c.upgrade()) else { return };
                // the heartbeat's conversion speed and device (convertStats.js; at most a sample every 30 s)
                if event["type"] == "progress" {
                    let rt = conv.runtime.clone();
                    conv.convert_stats.sample(&|| rt.active_encodes());
                    return;
                }
                if event["type"] == "snapshot" && event["snapshot"].is_object() {
                    match event.snap() {
                        Some(snap) => on_snapshot(&srv, &conv, &slim_snap(snap), true),
                        None => on_snapshot(&srv, &conv, &event["snapshot"], true),
                    }
                }
            }));
            let _ = s.converter.set(conv.clone());
            // jobs from before a restart (a paused one still owns its clips); only a list that
            // loaded settles rows (a failed one would end them all)
            if let Ok(list) = conv.runtime.service.list_summaries() {
                for job in list {
                    on_snapshot(&s, &conv, &job, false);
                }
                conv.listed.store(true, std::sync::atomic::Ordering::SeqCst);
                settle(&s, &conv);
            }
        })
        .ok();
}

/// The CPU's heat as conversion sees it: a clip does not start at `limit` °C or more, and
/// once held back none starts again until the CPU is below `limit - COOL_MARGIN`.
/// CONVERT_MAX_CPU_TEMP sets the limit (0 turns it off); 95 °C by default, just under where
/// desktop CPUs throttle themselves, so a PC that runs warm keeps converting at full speed.
struct CpuHeat {
    limit: f64,
    /// while held back: the last reading, and how many checks in a row could not read one
    hot: Mutex<Option<(f64, u32)>>,
}

const COOL_MARGIN: f64 = 7.0;

impl CpuHeat {
    fn from_env() -> CpuHeat {
        let limit = std::env::var("CONVERT_MAX_CPU_TEMP").ok().and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(95.0);
        CpuHeat { limit, hot: Mutex::new(None) }
    }

    fn hook(self: Arc<Self>) -> Arc<dyn Fn() -> Option<f64> + Send + Sync> {
        Arc::new(move || self.held_back_reading(|| cpu_temp_c(std::path::Path::new("/sys"))))
    }

    /// Some(°C) while clips are held back. A temperature that can't be read holds nothing
    /// back, except for a minute while already held (a missed reading is not a cool CPU).
    #[cfg(test)]
    fn held_back(&self, temp: Option<f64>) -> Option<f64> {
        self.held_back_reading(|| temp)
    }

    /// (the sensor is read inside the lock: a reading taken earlier never overrides a newer one)
    fn held_back_reading(&self, read: impl FnOnce() -> Option<f64>) -> Option<f64> {
        if self.limit <= 0.0 {
            return None;
        }
        // (one decision at a time: two workers never both read "cool" from a stale flag)
        let mut hot = self.hot.lock().unwrap_or_else(|p| p.into_inner());
        let temp = read();
        let resume_below = (self.limit - COOL_MARGIN).max(self.limit / 2.0);
        *hot = match (temp, *hot) {
            (Some(t), Some(_)) => (t >= resume_below).then_some((t, 0)),
            (Some(t), None) => (t >= self.limit).then_some((t, 0)),
            (None, Some((last, misses))) => (misses < 3).then_some((last, misses + 1)),
            (None, None) => None,
        };
        hot.map(|(t, _)| t)
    }
}

/// The hottest CPU sensor (coretemp, k10temp and the like), else the CPU thermal zone, in °C.
fn cpu_temp_c(sys: &std::path::Path) -> Option<f64> {
    let read = |p: std::path::PathBuf| std::fs::read_to_string(p).ok().and_then(|s| s.trim().parse::<f64>().ok()).map(|m| m / 1000.0);
    let mut best: Option<f64> = None;
    for e in std::fs::read_dir(sys.join("class/hwmon")).into_iter().flatten().flatten() {
        let name = std::fs::read_to_string(e.path().join("name")).unwrap_or_default();
        if !matches!(name.trim(), "coretemp" | "k10temp" | "zenpower" | "cpu_thermal") {
            continue;
        }
        for f in std::fs::read_dir(e.path()).into_iter().flatten().flatten() {
            let n = f.file_name().to_string_lossy().to_string();
            if n.starts_with("temp") && n.ends_with("_input") {
                if let Some(t) = read(f.path()) {
                    best = Some(best.map_or(t, |b: f64| b.max(t)));
                }
            }
        }
    }
    best.or_else(|| {
        std::fs::read_dir(sys.join("class/thermal")).into_iter().flatten().flatten()
            .find(|z| std::fs::read_to_string(z.path().join("type")).is_ok_and(|t| t.contains("x86_pkg_temp") || t.contains("cpu")))
            .and_then(|z| read(z.path().join("temp")))
    })
}

#[cfg(test)]
mod cpu_heat_tests {
    use super::*;

    #[test]
    fn clips_wait_at_the_limit_and_start_again_once_cooler_by_the_margin() {
        let h = CpuHeat { limit: 85.0, hot: Mutex::new(None) };
        assert_eq!(h.held_back(Some(84.0)), None);
        assert_eq!(h.held_back(Some(85.0)), Some(85.0));
        assert_eq!(h.held_back(Some(80.0)), Some(80.0), "still too warm to start again");
        assert_eq!(h.held_back(Some(77.9)), None);
        assert_eq!(h.held_back(Some(84.9)), None);
        assert_eq!(h.held_back(None), None, "an unreadable sensor holds nothing back");
        assert_eq!(h.held_back(Some(90.0)), Some(90.0));
        assert_eq!(h.held_back(None), Some(90.0), "a missed reading while hot is not a cool CPU");
        assert_eq!(h.held_back(None), Some(90.0));
        assert_eq!(h.held_back(None), Some(90.0));
        assert_eq!(h.held_back(None), None, "a sensor gone for a minute holds nothing back");
        let low = CpuHeat { limit: 6.0, hot: Mutex::new(None) };
        assert_eq!(low.held_back(Some(6.0)), Some(6.0));
        assert_eq!(low.held_back(Some(2.9)), None, "a limit under the margin still resumes");
        let off = CpuHeat { limit: 0.0, hot: Mutex::new(None) };
        assert_eq!(off.held_back(Some(99.0)), None);
    }

    #[test]
    fn a_saved_or_sentry_clip_belongs_to_its_event_folder() {
        assert_eq!(event_folder("SentryClips/2026-11-25_15-31-19/2026-11-25_15-27-11-front.mp4"), Some("SentryClips/2026-11-25_15-31-19"));
        assert_eq!(event_folder("SavedClips/2026-01-07_14-44-52/event.json"), Some("SavedClips/2026-01-07_14-44-52"));
        assert_eq!(event_folder("RecentClips/2026-12-01/2026-12-01_13-55-11-front.mp4"), None, "a Recent day is not one recording");
        assert_eq!(event_folder("SentryClips/loose.mp4"), None);
        assert_eq!(event_folder("Imported/2026-01-14_15-52-41/a.mp4"), None);
        assert_eq!(event_folder("TeslaCam/SavedClips/2026-11-10_06-00-00/2026-11-10_05-59-00-back.mp4"), Some("TeslaCam/SavedClips/2026-11-10_06-00-00"));
        assert_eq!(event_folder("TeslaCam/sentryclips/2026-11-10_06-00-00/a.mp4"), Some("TeslaCam/sentryclips/2026-11-10_06-00-00"));
        assert_eq!(event_folder("TeslaCam/SavedClips/loose.mp4"), None);
    }

    #[test]
    fn the_hottest_cpu_sensor_is_read() {
        let d = crate::converter::testutil::tempdir().unwrap();
        let chip = d.path().join("class/hwmon/hwmon3");
        std::fs::create_dir_all(&chip).unwrap();
        std::fs::write(chip.join("name"), "coretemp\n").unwrap();
        std::fs::write(chip.join("temp1_input"), "71000\n").unwrap();
        std::fs::write(chip.join("temp2_input"), "88000\n").unwrap();
        let nvme = d.path().join("class/hwmon/hwmon1");
        std::fs::create_dir_all(&nvme).unwrap();
        std::fs::write(nvme.join("name"), "nvme\n").unwrap();
        std::fs::write(nvme.join("temp1_input"), "95000\n").unwrap();
        assert_eq!(cpu_temp_c(d.path()), Some(88.0));
    }
}

/// A clip of a recording protected in Footage. A protection that can't be read holds the clip
/// back too: the converter replaces originals, and protected footage stays as it is.
fn protected_clip(s: &Server, abs: &str) -> bool {
    if abs.is_empty() {
        return true;
    }
    let app = s.app();
    let (v, root) = match crate::footage::vehicles::vehicle_root_or_unknown(app.vehicles.list(), std::path::Path::new(abs), |_| true) {
        Ok(Some(found)) => found,
        // not a vehicle's clip: nothing in Footage can protect it
        Ok(None) => return false,
        Err(_) => return true,
    };
    let real = crate::footage::safe_fs::resolve(std::path::Path::new(abs));
    let Ok(rel) = real.strip_prefix(&root) else { return true };
    let rel = rel.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/");
    let db = app.core.db();
    db.is_protected(&v.id, &rel).unwrap_or(true) || event_folder(&rel).is_some_and(|dir| db.is_protected_under(&v.id, dir).unwrap_or(true))
}

/// The event folder of a Saved or Sentry clip (one recording, protected as a whole).
/// The group folder may sit anywhere in the path (`TeslaCam/SavedClips/...`), as Footage reads it.
fn event_folder(rel: &str) -> Option<&str> {
    let parts: Vec<&str> = rel.split('/').collect();
    let mut start = 0;
    for (i, part) in parts.iter().enumerate() {
        let group = part.eq_ignore_ascii_case("SavedClips") || part.eq_ignore_ascii_case("SentryClips");
        // the group, then the event folder, then at least the clip's own name
        if group && i + 2 < parts.len() {
            return Some(&rel[..start + part.len() + 1 + parts[i + 1].len()]);
        }
        start += part.len() + 1;
    }
    None
}

/// POST /api/converter/invoke/:name
pub fn invoke(srv: &Arc<Server>, c: &mut CoreCtx) -> Result<Reply, HttpError> {
    if c.method == "GET" || c.method == "HEAD" { return super::converter_preview::image(srv, c); }
    let Some(conv) = srv.converter() else { return Ok(Reply::json(json!({ "ok": false, "error": { "code": "CONVERTER_STARTING" } }))) };
    let name = c.params.get("name").cloned().unwrap_or_default();
    let client = c.headers.get("x-client-id").and_then(|v| v.to_str().ok()).map(String::from);
    Ok(Reply::json(conv.bridge.invoke(&name, c.body.take(), client.as_deref())))
}

struct Stream {
    conv: Arc<Conv>,
    client: String,
    alive: Arc<std::sync::atomic::AtomicBool>,
}

// A slow browser reconnects and fetches current state instead of retaining the job's
// history. Include the SSE/envelope overhead above the bridge's snapshot size limit.
const EVENT_QUEUE_FRAMES: usize = 4;
const MAX_EVENT_FRAME_BYTES: usize = crate::converter::ipc::MAX_SNAPSHOT_BYTES + 1024;

#[cfg(test)]
mod event_queue_bounds_tests {
    use super::*;

    #[test]
    fn slow_progress_client_is_disconnected_instead_of_queuing_forever() {
        let (q, mut rx) = EventQueue::new(MAX_QUEUED_BYTES);
        for _ in 0..EVENT_QUEUE_FRAMES {
            assert!(q.push("progress"));
        }
        assert!(!q.push("one more"));
        while rx.try_recv().is_ok() {}
        assert_eq!(rx.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Disconnected));
        assert!(!q.push("later"), "an overflowed connection stays closed");
        let (q, _rx) = EventQueue::new(MAX_QUEUED_BYTES);
        assert!(!q.push(&"x".repeat(MAX_EVENT_FRAME_BYTES + 1)));
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.conv.bridge.detach(&self.client, &self.alive);
        *self.conv.streams.lock().unwrap() -= 1;
    }
}

/// How much one live-update stream may hold unsent before it is closed: a page that stops reading
/// (a phone gone off Wi-Fi with the connection still half open) must not grow memory without limit.
const MAX_QUEUED_BYTES: usize = 8 * 1024 * 1024;

/// One stream's unsent updates, bounded by bytes. Once full it closes for good: what is queued is
/// still sent, then the stream ends and the page's EventSource reconnects for a fresh snapshot.
#[derive(Clone)]
struct EventQueue {
    tx: Arc<Mutex<Option<tokio::sync::mpsc::Sender<String>>>>,
    queued: Arc<std::sync::atomic::AtomicUsize>,
    limit: usize,
}

impl EventQueue {
    fn new(limit: usize) -> (EventQueue, tokio::sync::mpsc::Receiver<String>) {
        let (tx, rx) = tokio::sync::mpsc::channel::<String>(EVENT_QUEUE_FRAMES);
        (EventQueue { tx: Arc::new(Mutex::new(Some(tx))), queued: Arc::new(std::sync::atomic::AtomicUsize::new(0)), limit }, rx)
    }

    /// queue one update; false once the stream is closed (gone or overflowed)
    fn push(&self, text: &str) -> bool {
        use std::sync::atomic::Ordering::SeqCst;
        let mut tx = self.tx.lock().unwrap();
        let Some(t) = tx.as_ref() else { return false };
        if text.len() > MAX_EVENT_FRAME_BYTES || self.queued.load(SeqCst).saturating_add(text.len()) > self.limit {
            *tx = None;
            return false;
        }
        self.queued.fetch_add(text.len(), SeqCst);
        if t.try_send(text.to_string()).is_err() {
            *tx = None;
            return false;
        }
        true
    }

    /// one update left the queue
    fn taken(&self, n: usize) {
        let _ = self.queued.fetch_update(std::sync::atomic::Ordering::SeqCst, std::sync::atomic::Ordering::SeqCst, |q| Some(q.saturating_sub(n)));
    }
}

#[cfg(test)]
mod event_queue_tests {
    use super::*;

    #[test]
    fn a_page_that_stops_reading_is_closed_not_buffered_forever() {
        let (q, mut rx) = EventQueue::new(10);
        assert!(q.push("12345"));
        assert!(q.push("12345"));
        assert!(!q.push("x"), "over the limit: closed");
        assert!(!q.push(""), "stays closed");
        assert_eq!(rx.try_recv().unwrap(), "12345");
        assert_eq!(rx.try_recv().unwrap(), "12345");
        assert!(matches!(rx.try_recv(), Err(tokio::sync::mpsc::error::TryRecvError::Disconnected)), "the stream ends after what was queued");
    }

    #[test]
    fn a_page_that_keeps_reading_keeps_its_stream() {
        let (q, mut rx) = EventQueue::new(10);
        for _ in 0..100 {
            assert!(q.push("12345678"));
            let t = rx.try_recv().unwrap();
            q.taken(t.len());
        }
        drop(rx);
        assert!(!q.push("1"), "the page went: closed");
    }
}

/// GET /api/converter/events?client=<id>: the live updates (Server-Sent Events).
pub async fn events(srv: Arc<Server>, a: ApiRaw) -> Res {
    let accept = a.ctx.accept_encoding().to_string();
    let Some(conv) = srv.converter().cloned() else { return error_json(503, "Converter is starting", None, &accept) };
    {
        let mut n = conv.streams.lock().unwrap();
        if *n >= MAX_STREAMS {
            return error_json(503, "Too many open connections.", None, &accept);
        }
        *n += 1;
    }
    let client: String = a.ctx.query.get("client").map(|c| c.encode_utf16().take(64).collect::<Vec<u16>>()).map(|u| String::from_utf16_lossy(&u)).unwrap_or_default();
    let (queue, rx) = EventQueue::new(MAX_QUEUED_BYTES);
    queue.push("event: hello\ndata: {}\n\n");
    let q = queue.clone();
    let alive = conv.bridge.attach_events(&client, Box::new(move |text: &str| q.push(text)));
    let guard = Stream { conv, client, alive };
    // (the stream ends when the page goes: the receiver is dropped, the bridge forgets the client;
    // or when the page stops reading: the queue overflows, closes, and the page reconnects)
    let body = futures_util::stream::unfold((rx, queue, guard), |(mut rx, queue, guard)| async move {
        let text = rx.recv().await?;
        queue.taken(text.len());
        Some((Ok::<_, std::convert::Infallible>(bytes::Bytes::from(text)), (rx, queue, guard)))
    });
    axum::http::Response::builder()
        .status(200)
        .header("content-type", "text/event-stream")
        .header("cache-control", "no-store")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(body))
        .unwrap()
}

/// Off-peak only: whether power is cheapest now. Rates that cannot be read are not "cheap now", so
/// automatic conversion waits; said once until they can be read (the scheduler asks every 30 s).
fn cheap_now(db: Arc<crate::core::db::Db>, log: crate::core::log::Scope) -> Arc<dyn Fn(i64) -> Option<bool> + Send + Sync> {
    let unread = crate::core::db::LogOnce::default();
    Arc::new(move |ms: i64| {
        let p = db.get("power");
        if let (true, Err(e)) = (unread.first("power", p.is_err()), &p) {
            log.warn(format!("Automatic conversion waits: the power rates could not be read: {e}"));
        }
        match p {
            Ok(p) => crate::ops::power::is_cheapest(&p.unwrap_or(Value::Null), ms),
            Err(_) => Some(false),
        }
    })
}

#[cfg(test)]
mod cheap_now_tests {
    use super::*;

    #[test]
    fn only_a_job_that_replaces_the_originals_frees_space() {
        let job = |mode: &str| json!({ "config": { "outputMode": mode }, "progressClips": 3, "counters": { "savedBytes": 900 } });
        assert_eq!(freed(&job("replace")), (3.0, 900.0));
        assert_eq!(freed(&job("separate")), (0.0, 0.0), "the originals stay on the share");
    }

    #[test]
    fn rates_that_cannot_be_read_are_not_cheap_and_are_said_once_until_they_can() {
        let db = Arc::new(crate::core::db::Db::memory().unwrap());
        let logger = crate::core::log::Logger::with("info", 100, true, None, 1);
        let cheap = cheap_now(db.clone(), logger.scope("converter"));
        let said = || logger.recent(100.0, "warn").iter().filter(|e| e.message.starts_with("Automatic conversion waits")).count();
        db.conn().execute_batch("CREATE TABLE gone (x); ALTER TABLE settings RENAME TO settings_kept; CREATE VIEW settings AS SELECT * FROM gone; DROP TABLE gone;").unwrap();
        assert_eq!((cheap(0), cheap(30_000)), (Some(false), Some(false)), "it waits");
        assert_eq!(said(), 1, "once, not every tick");
        db.conn().execute_batch("DROP VIEW settings; ALTER TABLE settings_kept RENAME TO settings;").unwrap();
        cheap(60_000);
        db.conn().execute_batch("CREATE TABLE gone (x); ALTER TABLE settings RENAME TO settings_kept; CREATE VIEW settings AS SELECT * FROM gone; DROP TABLE gone;").unwrap();
        cheap(90_000);
        assert_eq!(said(), 2, "again after it could be read");
    }
}

#[cfg(test)]
mod snapshot_order_tests {
    use super::*;

    #[test]
    fn an_older_snapshot_delivered_late_is_dropped() {
        let (mut j, mut other) = (None, None);
        let snap = |r: i64| json!({ "id": "j", "state": if r < 9 { "verifying" } else { "completed" }, "revision": r });
        assert!(take_newer(&mut j, &snap(8), true));
        assert!(take_newer(&mut j, &snap(9), true), "the job's end");
        assert!(!take_newer(&mut j, &snap(8), true), "the delayed 'verifying' after the end: it would reopen the row");
        assert!(take_newer(&mut j, &snap(9), true), "the same revision again");
        assert!(!take_newer(&mut j, &snap(9), false), "a startup summary must not erase live clip reasons");
        assert!(!take_newer(&mut j, &snap(8), false), "a late startup listing must not reopen a terminal job");
        assert!(take_newer(&mut j, &snap(10), true), "a retry runs it again");
        assert!(take_newer(&mut other, &snap(1), true), "each job by itself");
        assert!(take_newer(&mut j, &json!({ "id": "j" }), true), "no revision: taken as before");
    }

    #[test]
    fn each_job_has_its_own_snapshot_lock() {
        let revs: Mutex<HashMap<String, JobRev>> = Mutex::new(HashMap::new());
        let get = |id: &str| job_rev(&revs, id);
        let a = get("a");
        let _held = a.lock().unwrap();
        // (job a's snapshot is being mirrored: job b's is not held up, and a is the same lock again)
        assert!(get("b").try_lock().is_ok(), "another job's lock is free");
        assert!(get("a").try_lock().is_err(), "the same job's lock");
    }
}

#[cfg(test)]
mod slim_tests {
    //! A live snapshot is slimmed from its Snap as slim did from the whole snapshot.
    use super::*;
    use crate::converter::service::{snap_tests as jobs, Snap};

    fn reference_slim(s: &Value) -> Value {
        let mut out = s.clone();
        if s["items"].as_array().is_some_and(|a| !a.is_empty()) {
            let (converted, skipped, failed) = counts(s);
            let (clips, _) = job_progress(s);
            out["items"] = json!([]);
            out["itemCounts"] = json!({ "converted": converted, "skipped": skipped, "failed": failed });
            out["progressClips"] = json!(clips);
            let result = activity_result(s, &Value::Null, None);
            for k in ["itemKeptCounts", "itemFolderWaitCount"] {
                if let Some(v) = result.get(k) { out[k] = v.clone(); }
            }
        }
        out
    }

    #[test]
    fn run_summary_live_snap_carries_kept_and_waiting_reasons_into_activity() {
        let mut job = jobs::job("kept-and-waiting", 600).to_value();
        // Include a copied original and both source defects late in the job.
        job["items"][280]["resultCode"] = json!("no-savings");
        job["items"][289]["resultCode"] = json!("source-missing-reference-frames");
        job["items"][303]["resultCode"] = json!("source-mixed-video-settings");
        let m = crate::converter::jobstore::normalize_manifest(&job).unwrap();
        let full = jobs::reference_public_snapshot(&m);
        let want = activity_result(&full, &Value::Null, None);
        for code in ["no-savings", "source-missing-reference-frames", "source-mixed-video-settings"] {
            assert_eq!(want["itemKeptCounts"][code], 1, "{code}");
        }
        assert!(want["itemKeptCounts"]["too-short"].as_u64().unwrap() > 0);
        assert!(want["itemFolderWaitCount"].as_u64().unwrap() > 0);
        let snap = slim_snap(&Snap::of(&m));
        assert_eq!(snap["items"], json!([]));
        assert_eq!(activity_result(&snap, &Value::Null, None), want);
        assert_eq!(slim(&full), snap);
        assert_eq!(slim(&snap), snap);
    }

    #[test]
    fn slim_keeps_what_it_kept() {
        for n in [0, 3, 300] {
            let m = jobs::job(&format!("slim-{n}"), n);
            let full = jobs::reference_public_snapshot(&m);
            let want = reference_slim(&full);
            let text = serde_json::to_string(&want).unwrap();
            assert_eq!(serde_json::to_string(&slim(&full)).unwrap(), text, "{n} clips");
            let snap = Snap::of(&m);
            // (each clip's tally, found when it was made, counts as its fields do)
            assert_eq!(snap.clip_tally(), clip_counts((0..snap.len()).map(|k| snap.stored(k))), "{n} clips");
            let from_snap = slim_snap(&snap);
            assert_eq!(serde_json::to_string(&from_snap).unwrap(), text, "{n} clips");
            // what on_snapshot reads of a live snapshot is the same slimmed
            assert_eq!(job_progress(&from_snap), job_progress(&full));
            assert_eq!(counts(&from_snap), counts(&full));
            assert_eq!(serde_json::to_string(&slim(&from_snap)).unwrap(), text);
        }
        for odd in [json!(null), json!({ "items": 3 }), json!({ "items": [], "itemCounts": { "converted": 2 }, "progressClips": 7 }), json!({ "a": 1, "items": [{ "kind": "video", "state": "completed" }], "b": 2, "itemCounts": 1 })] {
            assert_eq!(serde_json::to_string(&slim(&odd)).unwrap(), serde_json::to_string(&reference_slim(&odd)).unwrap());
        }
    }
}
