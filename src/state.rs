use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tempfile::NamedTempFile;
use uuid::{Uuid, Version};

mod relink;
pub use relink::{ImageScan, MissingFolder};

#[cfg(test)]
mod relink_tests;

const SESSION_FILE: &str = "slideshow-session.json";
const CATALOG_FILE: &str = "saved-sequences.json";
const WINDOW_FILE: &str = "window-state.json";
const CORRUPT_CATALOG: &str =
    "Your saved sequences file is damaged or unsupported. Its contents were preserved.";

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    pub duration_seconds: f64,
    #[serde(rename = "loop")]
    pub repeat: bool,
    pub thumbnail_size: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            duration_seconds: 5.0,
            repeat: true,
            thumbnail_size: 220,
        }
    }
}

impl Settings {
    fn restore(value: &Value) -> Self {
        let default = Self::default();
        Self {
            duration_seconds: value["durationSeconds"]
                .as_f64()
                .filter(|value| (1.0..=3600.0).contains(value))
                .unwrap_or(default.duration_seconds),
            repeat: value["loop"].as_bool().unwrap_or(default.repeat),
            // JSON.parse treats 220 and 220.0 as the same integer.
            thumbnail_size: value["thumbnailSize"]
                .as_f64()
                .filter(|value| (160.0..=360.0).contains(value) && value.fract() == 0.0)
                .map(|value| value as u32)
                .unwrap_or(default.thumbnail_size),
        }
    }

    fn validate(self) -> Result<(), String> {
        if !(1.0..=3600.0).contains(&self.duration_seconds) {
            return Err("Choose a duration between 1 and 3,600 seconds.".into());
        }
        if !(160..=360).contains(&self.thumbnail_size) {
            return Err("Choose a thumbnail size between 160 and 360 pixels.".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct Image {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    available: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sequence {
    pub id: String,
    pub name: String,
    pub file_paths: Vec<PathBuf>,
    #[serde(flatten)]
    pub settings: Settings,
    created_at: String,
    updated_at: String,
}

impl Sequence {
    fn mark_updated(&mut self) {
        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        if now > self.updated_at {
            self.updated_at = now;
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct CatalogFile {
    version: u32,
    sequences: Vec<Sequence>,
}

struct Catalog {
    original: Option<Vec<u8>>,
    sequences: Vec<Sequence>,
}

impl Catalog {
    fn ensure_name_available(&self, name: &str, except_id: Option<&str>) -> Result<(), String> {
        let normalized = name.to_lowercase();
        if self.sequences.iter().any(|sequence| {
            Some(sequence.id.as_str()) != except_id && sequence.name.to_lowercase() == normalized
        }) {
            return Err("A sequence with that name already exists. Choose another name.".into());
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct ImportReport {
    pub added: usize,
    pub skipped: usize,
}

#[derive(Clone)]
pub struct Workspace {
    dir: PathBuf,
    pub images: Vec<Image>,
    pub ordered_ids: Vec<String>,
    pub settings: Settings,
    pub sequences: Vec<Sequence>,
    pub active_sequence_id: Option<String>,
    pub warning: Option<String>,
    positions: HashMap<String, usize>,
    unavailable_session: Option<Value>,
}

impl Workspace {
    pub fn empty(dir: PathBuf) -> Self {
        Self {
            dir,
            images: Vec::new(),
            ordered_ids: Vec::new(),
            settings: Settings::default(),
            sequences: Vec::new(),
            active_sequence_id: None,
            warning: None,
            positions: HashMap::new(),
            unavailable_session: None,
        }
    }

    pub fn load(dir: PathBuf) -> Result<Self, String> {
        let mut workspace = Self::empty(dir);
        let saved = read_file(&workspace.dir.join(SESSION_FILE))
            .map_err(|error| format!("Could not read slideshow settings: {error}"))?
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .unwrap_or(Value::Null);
        workspace.settings = Settings::restore(&saved);
        let version = saved["version"].as_f64();
        let ordered = saved["orderedIds"].as_array();
        let mut migrated = false;

        if version == Some(2.0) {
            if let Some(paths) = saved["filePaths"].as_array() {
                let images = paths
                    .iter()
                    .filter_map(Value::as_str)
                    .filter_map(|path| image_reference(Path::new(path)));
                workspace.replace_images(images);
                let inventory = workspace
                    .images
                    .iter()
                    .map(|image| json!(image.id))
                    .collect();
                workspace.ordered_ids = reconcile(&workspace.images, ordered, Some(&inventory));
            }
            workspace.active_sequence_id = saved["activeSequenceId"]
                .as_str()
                .filter(|id| valid_id(id))
                .map(str::to_owned);
        } else if (version == Some(1.0) || saved.get("version").is_none())
            && let Some(folder) = saved["folderPath"].as_str()
        {
            match scan_legacy_folder(Path::new(folder)) {
                Ok(images) => {
                    workspace.replace_images(images);
                    workspace.ordered_ids =
                        reconcile(&workspace.images, ordered, saved["imageIds"].as_array());
                    migrated = true;
                }
                Err(_) => workspace.unavailable_session = Some(saved.clone()),
            }
        }

        match workspace.read_catalog() {
            Ok(catalog) => {
                if let Some(id) = &workspace.active_sequence_id {
                    if let Some(active) =
                        catalog.sequences.iter().find(|sequence| &sequence.id == id)
                    {
                        // Older sessions omitted missing files even when the saved sequence kept them.
                        workspace.ordered_ids.clear();
                        for path in &active.file_paths {
                            let id = image_id(path);
                            if !workspace.positions.contains_key(&id)
                                && let Some(image) = image_reference(path)
                            {
                                workspace.insert_image(image);
                            }
                            workspace.ordered_ids.push(id);
                        }
                    } else {
                        workspace.active_sequence_id = None;
                    }
                }
                workspace.sequences = catalog.sequences;
            }
            Err(error) => workspace.warning = Some(error),
        }
        if migrated && let Err(error) = workspace.save_session() {
            workspace.warning = Some(error);
        }
        Ok(workspace)
    }

    pub fn ordered_images(&self) -> impl Iterator<Item = &Image> {
        self.selected_images().filter(|image| image.available)
    }

    pub fn missing_count(&self) -> usize {
        self.selected_images()
            .filter(|image| !image.available)
            .count()
    }

    fn selected_images(&self) -> impl Iterator<Item = &Image> {
        self.ordered_ids
            .iter()
            .filter_map(|id| self.image_by_id(id))
    }

    pub fn image_by_id(&self, id: &str) -> Option<&Image> {
        self.positions
            .get(id)
            .and_then(|&index| self.images.get(index))
    }

    pub fn import(
        &mut self,
        paths: &[PathBuf],
        before_id: Option<&str>,
    ) -> Result<ImportReport, String> {
        let mut next = self.clone();
        let mut report = ImportReport::default();
        let mut selected: HashSet<String> = next.ordered_ids.iter().cloned().collect();
        let mut added_ids = Vec::new();
        for path in paths {
            let Some(image) = resolve_image(path) else {
                report.skipped += 1;
                continue;
            };
            if selected.insert(image.id.clone()) {
                added_ids.push(image.id.clone());
                report.added += 1;
            } else {
                report.skipped += 1;
            }
            next.insert_image(image);
        }
        let index = insertion_index(&next.ordered_ids, before_id);
        next.ordered_ids.splice(index..index, added_ids);
        self.save_change(next)?;
        Ok(report)
    }

    pub fn move_image(&mut self, id: &str, before_id: Option<&str>) -> Result<(), String> {
        let Some(start) = self.ordered_ids.iter().position(|selected| selected == id) else {
            return Err("Choose an image in the current sequence.".into());
        };
        // Keep hidden missing files with the visible card that follows them.
        let group_start = |index: usize| {
            self.ordered_ids[..index]
                .iter()
                .rposition(|id| self.image_by_id(id).is_some_and(|image| image.available))
                .map_or(0, |previous| previous + 1)
        };
        let anchor = group_start(insertion_index(&self.ordered_ids, before_id));
        let first = group_start(start);
        let end = start + 1;
        if (first..=end).contains(&anchor) {
            return Ok(());
        }
        let mut next = self.clone();
        if anchor < first {
            next.ordered_ids[anchor..end].rotate_right(end - first);
        } else {
            next.ordered_ids[first..anchor].rotate_left(end - first);
        }
        self.save_change(next)
    }

    pub fn remove_image(&mut self, id: &str) -> Result<(), String> {
        if !self.ordered_ids.iter().any(|selected| selected == id) {
            return Err("Choose an image in the current sequence.".into());
        }
        let mut next = self.clone();
        next.ordered_ids.retain(|selected| selected != id);
        self.save_change(next)
    }

    pub fn reset_order(&mut self) -> Result<(), String> {
        let mut images: Vec<_> = self.images.iter().collect();
        images.sort_by(|left, right| compare_names(left, right));
        let mut next = self.clone();
        next.ordered_ids = images.into_iter().map(|image| image.id.clone()).collect();
        self.save_change(next)
    }

    pub fn set_settings(&mut self, settings: Settings) -> Result<(), String> {
        settings.validate()?;
        if self.settings == settings {
            return Ok(());
        }
        let mut next = self.clone();
        next.settings = settings;
        self.save_change(next)
    }

    pub fn create_sequence(&mut self, name: &str) -> Result<(), String> {
        let mut next = self.clone();
        next.replace_images(std::iter::empty());
        next.ordered_ids.clear();
        self.save_new_sequence(name, next)
    }

    pub fn save_as(&mut self, name: &str) -> Result<(), String> {
        self.save_new_sequence(name, self.clone())
    }

    fn save_new_sequence(&mut self, name: &str, mut next: Self) -> Result<(), String> {
        let name = normalize_name(name)?;
        let catalog = self.read_catalog()?;
        catalog.ensure_name_available(name, None)?;
        let id = Uuid::new_v4().to_string();
        let timestamp = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let sequence = Sequence {
            id: id.clone(),
            name: name.to_owned(),
            file_paths: next.selected_paths(),
            settings: next.settings,
            created_at: timestamp.clone(),
            updated_at: timestamp,
        };
        next.sequences = catalog.sequences.clone();
        next.sequences.push(sequence);
        next.active_sequence_id = Some(id);
        next.unavailable_session = None;
        self.commit(next, Some(&catalog), true)
    }

    pub fn rename_sequence(&mut self, id: &str, name: &str) -> Result<(), String> {
        let name = normalize_name(name)?;
        let catalog = self.read_catalog()?;
        let index = catalog
            .sequences
            .iter()
            .position(|item| item.id == id)
            .ok_or_else(|| "That saved sequence no longer exists.".to_owned())?;
        catalog.ensure_name_available(name, Some(id))?;

        let mut next = self.clone();
        next.sequences = catalog.sequences.clone();
        let sequence = &mut next.sequences[index];
        if sequence.name != name {
            sequence.name = name.to_owned();
            sequence.mark_updated();
        }
        self.commit(next, Some(&catalog), false)
    }

    pub fn move_sequence(&mut self, id: &str, before: Option<&str>) -> Result<(), String> {
        let catalog = self.read_catalog()?;
        let start = catalog
            .sequences
            .iter()
            .position(|sequence| sequence.id == id)
            .ok_or_else(|| "That saved sequence no longer exists.".to_owned())?;
        let anchor = match before {
            Some(before_id) => catalog
                .sequences
                .iter()
                .position(|sequence| sequence.id == before_id)
                .ok_or_else(|| "The destination sequence no longer exists.".to_owned())?,
            None => catalog.sequences.len(),
        };
        let destination = if start < anchor { anchor - 1 } else { anchor };
        if start == destination {
            return Ok(());
        }

        let mut next = self.clone();
        next.sequences = catalog.sequences.clone();
        let sequence = next.sequences.remove(start);
        next.sequences.insert(destination, sequence);
        self.commit(next, Some(&catalog), false)
    }

    pub fn select_sequence(&mut self, id: &str) -> Result<usize, String> {
        let catalog = self.read_catalog()?;
        let sequence = catalog
            .sequences
            .iter()
            .find(|sequence| sequence.id == id)
            .ok_or_else(|| "That saved sequence no longer exists.".to_owned())?;
        let mut next = self.clone();
        next.replace_images(
            sequence
                .file_paths
                .iter()
                .filter_map(|path| image_reference(path)),
        );
        next.ordered_ids = next.images.iter().map(|image| image.id.clone()).collect();
        let missing = next.missing_count();
        if !sequence.file_paths.is_empty() && next.ordered_images().next().is_none() {
            return Err("None of the images in this sequence are available. Use Locate missing images, then select the sequence again.".into());
        }
        next.settings = sequence.settings;
        next.active_sequence_id = Some(id.to_owned());
        next.sequences = catalog.sequences;
        next.unavailable_session = None;
        self.commit(next, None, true)?;
        Ok(missing)
    }

    pub fn delete_sequence(&mut self, id: &str) -> Result<(), String> {
        let catalog = self.read_catalog()?;
        if !catalog.sequences.iter().any(|sequence| sequence.id == id) {
            return Err("That saved sequence no longer exists.".into());
        }
        let mut next = self.clone();
        next.sequences = catalog
            .sequences
            .iter()
            .filter(|item| item.id != id)
            .cloned()
            .collect();
        let active = next.active_sequence_id.as_deref() == Some(id);
        if active {
            next.active_sequence_id = None;
        }
        self.commit(next, Some(&catalog), active)
    }

    fn replace_images(&mut self, images: impl IntoIterator<Item = Image>) {
        self.images.clear();
        self.positions.clear();
        for image in images {
            self.insert_image(image);
        }
    }

    fn insert_image(&mut self, image: Image) {
        if let Some(&index) = self.positions.get(&image.id) {
            self.images[index] = image;
        } else {
            self.positions.insert(image.id.clone(), self.images.len());
            self.images.push(image);
        }
    }

    fn selected_paths(&self) -> Vec<PathBuf> {
        self.selected_images()
            .map(|image| image.path.clone())
            .collect()
    }

    fn save_change(&mut self, mut next: Self) -> Result<(), String> {
        if !next.images.is_empty() {
            next.unavailable_session = None;
        }
        let Some(active_id) = self.active_sequence_id.as_deref() else {
            return self.commit(next, None, true);
        };
        let catalog = self.read_catalog()?;
        let selected = next.selected_paths();
        next.sequences = catalog.sequences.clone();
        if let Some(sequence) = next
            .sequences
            .iter_mut()
            .find(|sequence| sequence.id == active_id)
        {
            if sequence.file_paths != selected || sequence.settings != next.settings {
                sequence.file_paths = selected;
                sequence.settings = next.settings;
                sequence.mark_updated();
            }
        } else {
            next.active_sequence_id = None;
        }
        self.commit(next, Some(&catalog), true)
    }

    fn commit(
        &mut self,
        next: Self,
        catalog: Option<&Catalog>,
        save_session: bool,
    ) -> Result<(), String> {
        let catalog_path = self.dir.join(CATALOG_FILE);
        let changed_catalog = catalog.filter(|catalog| catalog.sequences != next.sequences);
        if changed_catalog.is_some() {
            let contents = CatalogFile {
                version: 1,
                sequences: next.sequences.clone(),
            };
            write_json(&catalog_path, &contents)
                .map_err(|error| format!("Could not save your sequences: {error}"))?;
        }
        if save_session && let Err(error) = next.save_session() {
            if let Some(catalog) = changed_catalog {
                let rollback = match &catalog.original {
                    Some(bytes) => write_bytes(&catalog_path, bytes),
                    None => fs::remove_file(catalog_path),
                };
                if let Err(rollback_error) = rollback {
                    return Err(format!(
                        "{error} The saved sequences could not be restored: {rollback_error}"
                    ));
                }
            }
            return Err(error);
        }
        *self = next;
        Ok(())
    }

    fn save_session(&self) -> Result<(), String> {
        let mut value = if let Some(saved) = &self.unavailable_session {
            saved.clone()
        } else {
            json!({
                "version": 2,
                "filePaths": self.images.iter().map(|image| &image.path).collect::<Vec<_>>(),
                "orderedIds": self.ordered_ids,
            })
        };
        value["durationSeconds"] = json!(self.settings.duration_seconds);
        value["loop"] = json!(self.settings.repeat);
        value["thumbnailSize"] = json!(self.settings.thumbnail_size);
        if value["version"].as_f64() == Some(2.0) {
            value["activeSequenceId"] = json!(self.active_sequence_id);
        } else {
            value["version"] = json!(1);
        }
        write_json(&self.dir.join(SESSION_FILE), &value)
            .map_err(|error| format!("Could not save your slideshow settings: {error}"))
    }

    fn read_catalog(&self) -> Result<Catalog, String> {
        let original = read_file(&self.dir.join(CATALOG_FILE))
            .map_err(|error| format!("Could not read your saved sequences: {error}"))?;
        let sequences = match &original {
            Some(bytes) => decode_catalog(bytes).ok_or_else(|| CORRUPT_CATALOG.to_owned())?,
            None => Vec::new(),
        };
        Ok(Catalog {
            original,
            sequences,
        })
    }
}

fn decode_catalog(bytes: &[u8]) -> Option<Vec<Sequence>> {
    let mut value: Value = serde_json::from_slice(bytes).ok()?;
    // Match the original JSON format's eight required fields and validate values before editing.
    for record in value.get_mut("sequences")?.as_array_mut()? {
        if record.as_object()?.len() != 8 {
            return None;
        }
        if let Some(size) = record["thumbnailSize"].as_f64()
            && (160.0..=360.0).contains(&size)
            && size.fract() == 0.0
        {
            record["thumbnailSize"] = json!(size as u32);
        }
    }
    if value["version"].as_f64()? != 1.0 {
        return None;
    }
    value["version"] = json!(1);
    let store: CatalogFile = serde_json::from_value(value).ok()?;
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    for sequence in &store.sequences {
        let mut image_ids = HashSet::new();
        if !valid_id(&sequence.id)
            || normalize_name(&sequence.name).ok()? != sequence.name
            || !ids.insert(&sequence.id)
            || !names.insert(sequence.name.to_lowercase())
            || !valid_timestamp(&sequence.created_at)
            || !valid_timestamp(&sequence.updated_at)
            || sequence.created_at > sequence.updated_at
            || sequence.settings.validate().is_err()
            || sequence.file_paths.iter().any(|path| {
                !path.is_absolute()
                    || path.to_string_lossy().contains('\0')
                    || !supported_image(path)
                    || !image_ids.insert(image_id(path))
            })
        {
            return None;
        }
    }
    Some(store.sequences)
}

fn normalize_name(name: &str) -> Result<&str, String> {
    if name.chars().any(char::is_control) {
        return Err("Choose a sequence name without control characters.".into());
    }
    let name =
        name.trim_matches(|character: char| character.is_whitespace() || character == '\u{feff}');
    if !(1..=80).contains(&name.encode_utf16().count()) {
        return Err("Choose a sequence name between 1 and 80 characters.".into());
    }
    Ok(name)
}

fn valid_id(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|uuid| {
        uuid.get_version() == Some(Version::Random)
            && matches!(id.as_bytes().get(19), Some(b'8' | b'9' | b'a' | b'b'))
            && uuid.to_string() == id
    })
}

fn valid_timestamp(value: &str) -> bool {
    DateTime::parse_from_rfc3339(value).is_ok_and(|time| {
        time.with_timezone(&Utc)
            .to_rfc3339_opts(SecondsFormat::Millis, true)
            == value
    })
}

fn insertion_index(ids: &[String], before_id: Option<&str>) -> usize {
    before_id
        .and_then(|anchor| ids.iter().position(|id| id == anchor))
        .unwrap_or(ids.len())
}

fn reconcile(
    images: &[Image],
    ordered: Option<&Vec<Value>>,
    previous: Option<&Vec<Value>>,
) -> Vec<String> {
    let available: HashSet<_> = images.iter().map(|image| image.id.as_str()).collect();
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    if let Some(ordered) = ordered {
        for id in ordered.iter().filter_map(Value::as_str) {
            if available.contains(id) && seen.insert(id.to_owned()) {
                result.push(id.to_owned());
            }
        }
    }
    let previous: HashSet<_> = if ordered.is_some() && previous.is_some() {
        previous
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect()
    } else {
        HashSet::new()
    };
    for image in images {
        if !previous.contains(image.id.as_str()) && seen.insert(image.id.clone()) {
            result.push(image.id.clone());
        }
    }
    result
}

fn supported_image(path: &Path) -> bool {
    let extension = path.extension().and_then(|value| value.to_str());
    extension.is_some_and(|value| {
        matches!(
            value.to_ascii_lowercase().as_str(),
            "jpg" | "jpeg" | "png" | "webp" | "gif" | "bmp" | "avif"
        )
    })
}

fn compatible_path(path: &Path) -> PathBuf {
    if cfg!(windows)
        && let Some(text) = path.to_str()
    {
        // Windows canonicalize returns verbatim paths. Electron saves ordinary drive and UNC paths.
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            if rest
                .get(..4)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"UNC\"))
            {
                return PathBuf::from(format!(r"\\{}", &rest[4..]));
            }
            if rest.as_bytes().get(1..3) == Some(b":\\") {
                return PathBuf::from(rest);
            }
        }
    }
    path.to_owned()
}

fn image_id(path: &Path) -> String {
    let path = compatible_path(path);
    let text = path.to_string_lossy();
    let stable = if cfg!(windows) {
        text.replace('/', "\\").to_lowercase()
    } else {
        text.into_owned()
    };
    format!("{:x}", Sha256::digest(stable.as_bytes()))
}

fn resolve_image(path: &Path) -> Option<Image> {
    if !path.is_absolute() || !supported_image(path) {
        return None;
    }
    let canonical = fs::canonicalize(path).ok()?;
    if !supported_image(&canonical) || !canonical.is_file() {
        return None;
    }
    file_record(compatible_path(&canonical))
}

// Keep the original path and its position even while the file is offline.
fn image_reference(path: &Path) -> Option<Image> {
    if !path.is_absolute() || !supported_image(path) || path.to_string_lossy().contains('\0') {
        return None;
    }
    let mut image = file_record(compatible_path(path))?;
    image.available = path.is_file();
    Some(image)
}

fn file_record(path: PathBuf) -> Option<Image> {
    path.to_str()?;
    let name = path.file_name()?.to_str()?.to_owned();
    Some(Image {
        id: image_id(&path),
        name,
        path,
        available: true,
    })
}

fn scan_legacy_folder(path: &Path) -> io::Result<Vec<Image>> {
    let directory = fs::canonicalize(path)?;
    let mut images = Vec::new();
    for entry in fs::read_dir(&directory)? {
        let entry = entry?;
        let path = entry.path();
        if entry.file_type()?.is_file()
            && supported_image(&path)
            && let Some(image) = file_record(compatible_path(&path))
        {
            images.push(image);
        }
    }
    images.sort_by(compare_names);
    Ok(images)
}

fn compare_names(left: &Image, right: &Image) -> std::cmp::Ordering {
    natord::compare_ignore_case(&left.name, &right.name).then_with(|| left.name.cmp(&right.name))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            width: 1280,
            height: 860,
            maximized: false,
        }
    }
}

impl WindowState {
    pub const MIN_WIDTH: u32 = 900;
    pub const MIN_HEIGHT: u32 = 640;

    pub fn load(dir: &Path) -> Self {
        read_file(&dir.join(WINDOW_FILE))
            .ok()
            .flatten()
            .and_then(|bytes| serde_json::from_slice::<Self>(&bytes).ok())
            .filter(|state| state.width >= Self::MIN_WIDTH && state.height >= Self::MIN_HEIGHT)
            .unwrap_or_default()
    }

    pub fn fit(self, width: u32, height: u32) -> Self {
        let mut state = self;
        if width > 0 {
            state.width = state.width.min(width.max(Self::MIN_WIDTH));
        }
        if height > 0 {
            state.height = state.height.min(height.max(Self::MIN_HEIGHT));
        }
        state
    }

    pub fn save(self, dir: &Path) -> Result<(), String> {
        let state = if self.width < Self::MIN_WIDTH || self.height < Self::MIN_HEIGHT {
            Self::default()
        } else {
            self
        };
        write_json(&dir.join(WINDOW_FILE), &state)
            .map_err(|error| format!("Could not save the window size: {error}"))
    }
}

fn read_file(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn write_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    write_bytes(path, &serde_json::to_vec_pretty(value)?)
}

fn write_bytes(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let directory = path.parent().expect("settings files have a parent");
    fs::create_dir_all(directory)?;
    let mut temporary = NamedTempFile::new_in(directory)?;
    temporary.write_all(bytes)?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|error| error.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn original(dir: &Path, name: &str) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, b"original contents").unwrap();
        compatible_path(&fs::canonicalize(path).unwrap())
    }

    fn selected_names(workspace: &Workspace) -> Vec<&str> {
        workspace
            .ordered_images()
            .map(|image| image.name.as_str())
            .collect()
    }

    #[test]
    fn legacy_migration_preserves_selection_and_stops_discovering_new_files() {
        let folder = tempfile::tempdir().unwrap();
        let settings = tempfile::tempdir().unwrap();
        let excluded = original(folder.path(), "photo2.png");
        let selected = original(folder.path(), "photo10.png");
        original(folder.path(), "photo3.png");
        let session = settings.path().join(SESSION_FILE);
        write_json(
            &session,
            &json!({
                "version": 1,
                "folderPath": folder.path(),
                "imageIds": [image_id(&excluded), image_id(&selected)],
                "orderedIds": [image_id(&selected)],
                "durationSeconds": 9.25,
                "loop": false,
            }),
        )
        .unwrap();

        let mut workspace = Workspace::load(settings.path().to_owned()).unwrap();
        assert_eq!(selected_names(&workspace), ["photo10.png", "photo3.png"]);
        assert_eq!(workspace.settings.duration_seconds, 9.25);
        assert!(!workspace.settings.repeat);
        assert_eq!(workspace.settings.thumbnail_size, 220);
        let saved: Value = serde_json::from_slice(&fs::read(&session).unwrap()).unwrap();
        assert_eq!(saved["version"], 2);
        assert!(saved.get("folderPath").is_none());

        original(folder.path(), "photo4.png");
        workspace = Workspace::load(settings.path().to_owned()).unwrap();
        assert_eq!(selected_names(&workspace), ["photo10.png", "photo3.png"]);
        workspace.reset_order().unwrap();
        assert_eq!(
            selected_names(&workspace),
            ["photo2.png", "photo3.png", "photo10.png"]
        );
        assert_eq!(fs::read(excluded).unwrap(), b"original contents");
    }

    #[test]
    fn imports_preserve_drop_order_and_reinstate_only_excluded_duplicates() {
        let folder = tempfile::tempdir().unwrap();
        let settings = tempfile::tempdir().unwrap();
        let a = original(folder.path(), "a.PNG");
        let b = original(folder.path(), "b.png");
        let c = original(folder.path(), "c.png");
        let mut workspace = Workspace::load(settings.path().to_owned()).unwrap();
        workspace.import(&[a.clone(), b.clone()], None).unwrap();
        workspace.remove_image(&image_id(&a)).unwrap();
        let report = workspace
            .import(
                &[c.clone(), a.clone(), b.clone(), a.clone()],
                Some(&image_id(&b)),
            )
            .unwrap();
        assert_eq!((report.added, report.skipped), (2, 2));
        assert_eq!(selected_names(&workspace), ["c.png", "a.PNG", "b.png"]);
        workspace.move_image(&image_id(&c), None).unwrap();
        let workspace = Workspace::load(settings.path().to_owned()).unwrap();
        assert_eq!(selected_names(&workspace), ["a.PNG", "b.png", "c.png"]);
    }

    #[test]
    fn shuffle_includes_each_available_file_once_across_sequences_and_the_gallery() {
        let folder = tempfile::tempdir().unwrap();
        let mut workspace = Workspace::load(folder.path().to_owned()).unwrap();
        let a = original(folder.path(), "a.png");
        let b = original(folder.path(), "b.png");
        let shared = original(folder.path(), "shared.png");
        let missing = original(folder.path(), "missing.png");
        let removed = original(folder.path(), "removed.png");
        workspace
            .import(&[a.clone(), shared.clone(), missing.clone()], None)
            .unwrap();
        workspace.save_as("First").unwrap();
        workspace.create_sequence("Second").unwrap();
        workspace
            .import(&[shared.clone(), b.clone(), removed.clone()], None)
            .unwrap();
        workspace.remove_image(&image_id(&removed)).unwrap();
        fs::remove_file(missing).unwrap();

        let before = workspace.sequences.clone();
        let paths = workspace.scan_images().unwrap().into_available_paths();
        assert_eq!(paths.len(), 3);
        assert_eq!(
            paths.into_iter().collect::<HashSet<_>>(),
            HashSet::from([a, b, shared])
        );
        assert_eq!(workspace.sequences, before);
        assert_eq!(selected_names(&workspace), ["shared.png", "b.png"]);
    }

    #[test]
    fn shuffle_checks_the_unnamed_gallery_for_files_that_have_gone_missing() {
        let folder = tempfile::tempdir().unwrap();
        let mut workspace = Workspace::load(folder.path().to_owned()).unwrap();
        let path = original(folder.path(), "photo.png");
        workspace.import(std::slice::from_ref(&path), None).unwrap();
        assert_eq!(
            workspace.scan_images().unwrap().into_available_paths(),
            [path.clone()]
        );
        fs::remove_file(path).unwrap();
        assert!(
            workspace
                .scan_images()
                .unwrap()
                .into_available_paths()
                .is_empty()
        );
    }

    #[test]
    fn active_sequences_autosave_missing_references_and_intentional_removals() {
        let folder = tempfile::tempdir().unwrap();
        let settings = tempfile::tempdir().unwrap();
        let a = original(folder.path(), "a.png");
        let b = original(folder.path(), "b.png");
        let c = original(folder.path(), "c.png");
        let mut workspace = Workspace::load(settings.path().to_owned()).unwrap();
        workspace
            .import(&[a.clone(), b.clone(), c.clone()], None)
            .unwrap();
        workspace.save_as("First").unwrap();
        let first = workspace.active_sequence_id.clone().unwrap();
        workspace.create_sequence("Empty").unwrap();
        let empty = workspace.active_sequence_id.clone().unwrap();

        fs::remove_file(&b).unwrap();
        assert_eq!(workspace.select_sequence(&empty).unwrap(), 0);
        assert!(workspace.selected_paths().is_empty());
        assert_eq!(workspace.select_sequence(&first).unwrap(), 1);
        workspace
            .move_image(&image_id(&c), Some(&image_id(&a)))
            .unwrap();
        workspace.remove_image(&image_id(&a)).unwrap();
        let loaded = Workspace::load(settings.path().to_owned()).unwrap();
        assert_eq!(loaded.active_sequence_id.as_deref(), Some(first.as_str()));
        assert_eq!(loaded.sequences[0].file_paths, [b.clone(), c.clone()]);
        assert_eq!(selected_names(&loaded), ["c.png"]);

        original(folder.path(), "b.png");
        assert_eq!(workspace.select_sequence(&first).unwrap(), 0);
        assert_eq!(workspace.selected_paths(), [b.clone(), c.clone()]);
        workspace.remove_image(&image_id(&b)).unwrap();
        workspace.remove_image(&image_id(&c)).unwrap();
        assert!(workspace.sequences[0].file_paths.is_empty());
        workspace.delete_sequence(&first).unwrap();
        assert_eq!(workspace.active_sequence_id, None);
        assert_eq!(workspace.sequences.len(), 1);
        assert_eq!(fs::read(b).unwrap(), b"original contents");
    }

    #[test]
    fn renaming_preserves_the_active_session_and_missing_references() {
        let folder = tempfile::tempdir().unwrap();
        let a = original(folder.path(), "a.png");
        let b = original(folder.path(), "b.png");
        let mut workspace = Workspace::load(folder.path().to_owned()).unwrap();
        workspace.import(&[b.clone(), a.clone()], None).unwrap();
        workspace.save_as("Original").unwrap();
        let id = workspace.active_sequence_id.clone().unwrap();
        fs::remove_file(&b).unwrap();
        assert_eq!(workspace.select_sequence(&id).unwrap(), 1);

        let before = workspace.sequences[0].clone();
        let session_path = folder.path().join(SESSION_FILE);
        let session_before = fs::read(&session_path).unwrap();
        workspace.rename_sequence(&id, "  New name  ").unwrap();

        let reloaded = Workspace::load(folder.path().to_owned()).unwrap();
        assert_eq!(reloaded.active_sequence_id, Some(id));
        assert_eq!(selected_names(&reloaded), ["a.png"]);
        assert_eq!(fs::read(session_path).unwrap(), session_before);
        let renamed = &reloaded.sequences[0];
        assert_eq!(renamed.name, "New name");
        assert_eq!(renamed.id, before.id);
        assert_eq!(renamed.created_at, before.created_at);
        assert!(renamed.updated_at >= before.updated_at);
        assert_eq!(renamed.settings, before.settings);
        assert_eq!(renamed.file_paths, [b, a]);
    }

    #[test]
    fn renaming_validates_names_without_switching_sequences() {
        let folder = tempfile::tempdir().unwrap();
        let mut workspace = Workspace::load(folder.path().to_owned()).unwrap();
        workspace.create_sequence("First").unwrap();
        let first = workspace.active_sequence_id.clone().unwrap();
        workspace.create_sequence("Second").unwrap();
        let second = workspace.sequences[1].clone();
        let catalog_path = folder.path().join(CATALOG_FILE);
        let catalog_before = fs::read(&catalog_path).unwrap();

        for invalid in ["", "   ", "second", "with\nnewline", &"a".repeat(81)] {
            assert!(workspace.rename_sequence(&first, invalid).is_err());
        }
        assert!(workspace.rename_sequence("unknown", "New name").is_err());
        workspace.rename_sequence(&first, "  First  ").unwrap();
        assert_eq!(fs::read(catalog_path).unwrap(), catalog_before);

        workspace.rename_sequence(&first, "FIRST").unwrap();
        let reloaded = Workspace::load(folder.path().to_owned()).unwrap();
        assert_eq!(
            reloaded.active_sequence_id.as_deref(),
            Some(second.id.as_str())
        );
        assert_eq!(reloaded.sequences[0].name, "FIRST");
        assert_eq!(reloaded.sequences[1], second);
    }

    #[test]
    fn moving_sequences_saves_catalog_order_and_preserves_the_active_session() {
        let folder = tempfile::tempdir().unwrap();
        let a = original(folder.path(), "a.png");
        let b = original(folder.path(), "b.png");
        let mut workspace = Workspace::load(folder.path().to_owned()).unwrap();
        workspace.create_sequence("First").unwrap();
        workspace.create_sequence("Second").unwrap();
        workspace.import(&[b, a], None).unwrap();
        workspace.save_as("Third").unwrap();
        let original_order = workspace.sequences.clone();
        let [first, second, third] = original_order.as_slice() else {
            panic!("expected three saved sequences");
        };
        let session_path = folder.path().join(SESSION_FILE);
        let session_before = fs::read(&session_path).unwrap();

        workspace.move_sequence(&first.id, Some(&third.id)).unwrap();
        workspace
            .move_sequence(&third.id, Some(&second.id))
            .unwrap();
        workspace.move_sequence(&second.id, None).unwrap();

        let catalog_path = folder.path().join(CATALOG_FILE);
        let catalog_after = fs::read(&catalog_path).unwrap();
        assert!(workspace.move_sequence("unknown", None).is_err());
        assert!(workspace.move_sequence(&first.id, Some("unknown")).is_err());
        workspace.move_sequence(&first.id, Some(&first.id)).unwrap();
        assert_eq!(fs::read(catalog_path).unwrap(), catalog_after);
        assert_eq!(fs::read(session_path).unwrap(), session_before);

        let reloaded = Workspace::load(folder.path().to_owned()).unwrap();
        assert_eq!(
            reloaded.sequences,
            [third.clone(), first.clone(), second.clone()]
        );
        assert_eq!(workspace.sequences, reloaded.sequences);
        assert_eq!(
            reloaded.active_sequence_id.as_deref(),
            Some(third.id.as_str())
        );
        assert_eq!(selected_names(&reloaded), ["b.png", "a.png"]);
    }

    #[test]
    fn failed_session_commit_rolls_back_sequence_catalog_and_live_changes() {
        let folder = tempfile::tempdir().unwrap();
        let mut workspace = Workspace::load(folder.path().to_owned()).unwrap();
        workspace.create_sequence("First").unwrap();
        let catalog_path = folder.path().join(CATALOG_FILE);
        let catalog_before = fs::read(&catalog_path).unwrap();
        let session_path = folder.path().join(SESSION_FILE);
        fs::remove_file(&session_path).unwrap();
        fs::create_dir(&session_path).unwrap();

        let updated = Settings {
            duration_seconds: 10.0,
            ..workspace.settings
        };
        assert!(workspace.set_settings(updated).is_err());
        assert!(workspace.create_sequence("Second").is_err());
        assert_eq!(workspace.settings.duration_seconds, 5.0);
        assert_eq!(workspace.sequences.len(), 1);
        assert_eq!(fs::read(catalog_path).unwrap(), catalog_before);
    }

    #[test]
    fn corrupt_catalog_is_preserved_and_can_be_reported_with_usable_images() {
        let folder = tempfile::tempdir().unwrap();
        let a = original(folder.path(), "a.png");
        let mut workspace = Workspace::load(folder.path().to_owned()).unwrap();
        workspace.import(&[a], None).unwrap();
        let catalog_path = folder.path().join(CATALOG_FILE);
        fs::write(&catalog_path, b"[]").unwrap();
        let mut workspace = Workspace::load(folder.path().to_owned()).unwrap();

        assert_eq!(selected_names(&workspace), ["a.png"]);
        assert_eq!(workspace.warning.as_deref(), Some(CORRUPT_CATALOG));
        assert!(workspace.save_as("Keep").is_err());
        assert_eq!(fs::read(catalog_path).unwrap(), b"[]");
    }

    #[cfg(windows)]
    #[test]
    fn windows_ids_match_electron_case_and_verbatim_path_handling() {
        let ordinary = Path::new(r"D:\Photos\Étude.PNG");
        let verbatim = Path::new(r"\\?\D:\PHOTOS\ÉTUDE.png");
        let expected = format!("{:x}", Sha256::digest(r"d:\photos\étude.png".as_bytes()));
        assert_eq!(image_id(ordinary), expected);
        assert_eq!(image_id(verbatim), expected);
        assert_eq!(
            image_id(Path::new(r"\\?\UNC\SERVER\Share\Photo.png")),
            image_id(Path::new(r"\\Server\Share\photo.png"))
        );
    }
}
