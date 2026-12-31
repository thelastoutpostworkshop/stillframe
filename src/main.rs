#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod gallery;
mod media;
mod platform;
mod player;
mod state;

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread;
use std::time::{Duration, Instant};

use eframe::egui::{self, Color32, RichText};

use gallery::{Gallery, GalleryAction};
use media::ImageCache;
use platform::{DisplayWakeGuard, ExplorerDropTarget};
use player::Player;
use state::{ImageScan, MissingFolder, WindowState, Workspace};

const SETTINGS_FILES: [&str; 3] = [
    "slideshow-session.json",
    "saved-sequences.json",
    "window-state.json",
];
const INK: Color32 = Color32::from_rgb(25, 45, 61);
const MUTED: Color32 = Color32::from_rgb(88, 109, 115);
const TEAL: Color32 = Color32::from_rgb(33, 124, 114);
const SEQUENCE_ROW_HEIGHT: f32 = 32.0;
const SEQUENCE_ROW_GAP: f32 = 4.0;
const BORDER: Color32 = Color32::from_rgb(214, 225, 218);
const PAPER: Color32 = Color32::from_rgb(249, 251, 247);

fn main() {
    if let Err(error) = run() {
        rfd::MessageDialog::new()
            .set_title("Stillframe could not start")
            .set_description(&error)
            .set_level(rfd::MessageLevel::Error)
            .show();
    }
}

fn run() -> Result<(), String> {
    let settings_dir = settings_directory().map_err(|error| error.to_string())?;
    fs::create_dir_all(&settings_dir)
        .map_err(|error| format!("Could not create the settings directory: {error}"))?;
    let settings_lock = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(settings_dir.join(".stillframe.lock"))
        .map_err(|error| format!("Could not open the workspace lock: {error}"))?;
    settings_lock
        .try_lock()
        .map_err(|error| format!("The workspace is currently in use: {error}"))?;
    let workspace = Workspace::load(settings_dir.clone())?;
    let window = WindowState::load(&settings_dir);
    let icon = application_icon();
    let mut viewport = egui::ViewportBuilder::default()
        .with_inner_size([window.width as f32, window.height as f32])
        .with_min_inner_size([900.0, 640.0])
        .with_maximized(window.maximized)
        .with_drag_and_drop(false);
    if let Some(icon) = &icon {
        viewport = viewport.with_icon(icon.clone());
    }
    let options = eframe::NativeOptions {
        viewport,
        centered: true,
        ..Default::default()
    };
    eframe::run_native(
        "Stillframe",
        options,
        Box::new(move |cc| {
            configure_style(&cc.egui_ctx);
            Ok(Box::new(Stillframe::new(
                workspace,
                window,
                settings_dir,
                icon,
            )))
        }),
    )
    .map_err(|error| error.to_string())
}

fn settings_directory() -> io::Result<PathBuf> {
    if let Some(path) =
        std::env::var_os("STILLFRAME_RUST_USER_DATA").filter(|path| !path.is_empty())
    {
        return Ok(PathBuf::from(path));
    }
    let app_data = std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "Windows application data is unavailable.",
            )
        })?;
    let rust_data = app_data.join("Stillframe Rust");
    if !rust_data.exists() {
        import_electron_settings(&app_data.join("stillframe"), &rust_data)?;
    }
    Ok(rust_data)
}

fn import_electron_settings(source: &Path, destination: &Path) -> io::Result<()> {
    let Some(parent) = destination.parent() else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid settings directory.",
        ));
    };
    let staging = tempfile::tempdir_in(parent)?;
    for name in SETTINGS_FILES {
        match fs::copy(source.join(name), staging.path().join(name)) {
            Ok(_) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
    }
    match fs::rename(staging.path(), destination) {
        Ok(()) => Ok(()),
        Err(_) if destination.is_dir() => Ok(()),
        Err(error) => Err(error),
    }
}

fn application_icon() -> Option<Arc<egui::IconData>> {
    let image = image::load_from_memory_with_format(
        include_bytes!("../assets/icon.ico"),
        image::ImageFormat::Ico,
    )
    .ok()?
    .into_rgba8();
    let (width, height) = image.dimensions();
    Some(Arc::new(egui::IconData {
        rgba: image.into_raw(),
        width,
        height,
    }))
}

fn configure_style(ctx: &egui::Context) {
    let mut style = egui::Style::default();
    style.visuals = egui::Visuals::light();
    style.visuals.override_text_color = Some(INK);
    style.visuals.panel_fill = PAPER;
    style.visuals.window_fill = Color32::WHITE;
    style.visuals.faint_bg_color = Color32::from_rgb(237, 244, 237);
    style.visuals.selection.bg_fill = Color32::from_rgb(206, 230, 217);
    style.visuals.hyperlink_color = TEAL;
    style.spacing.item_spacing = egui::vec2(9.0, 8.0);
    style.spacing.button_padding = egui::vec2(10.0, 6.0);
    style.spacing.interact_size.y = 32.0;
    ctx.set_style(style);
}

fn primary_button(text: &str) -> egui::Button<'_> {
    egui::Button::new(RichText::new(text).strong().color(Color32::WHITE)).fill(TEAL)
}

fn notice_badge(ui: &mut egui::Ui, text: &str) {
    egui::Frame::new()
        .fill(Color32::from_rgb(235, 244, 235))
        .corner_radius(5)
        .inner_margin(egui::Margin::symmetric(8, 4))
        .show(ui, |ui| {
            ui.label(RichText::new(text).small().color(MUTED));
        });
}

fn saved_sequence_row(
    ui: &mut egui::Ui,
    sequence: &state::Sequence,
    active: bool,
    draggable: bool,
) -> egui::Response {
    let count = image_count(sequence.file_paths.len());
    let label = if active {
        format!("{}, {count}, active", sequence.name)
    } else {
        format!("{}, {count}", sequence.name)
    };

    let row_id = ui.id().with(&sequence.id);
    ui.scope_builder(egui::UiBuilder::new().id(row_id), |ui| {
        let marker = egui::Id::new("active-sequence-marker");
        let mut button = egui::Button::selectable(
            active,
            (egui::Atom::custom(marker, [11.0, 11.0]), &sequence.name),
        )
        .min_size(egui::vec2(ui.available_width(), SEQUENCE_ROW_HEIGHT))
        .truncate()
        .right_text(RichText::new(&count).small().color(MUTED));
        if draggable {
            button = button.sense(egui::Sense::click_and_drag());
        }
        if active {
            button = button.fill(Color32::from_rgb(217, 239, 229));
        }
        let layout = button.atom_ui(ui);
        if active && let Some(rect) = layout.rect(marker) {
            let center = rect.center();
            ui.painter().add(egui::Shape::line(
                vec![
                    center + egui::vec2(-4.0, 0.0),
                    center + egui::vec2(-1.0, 3.0),
                    center + egui::vec2(4.0, -3.0),
                ],
                egui::Stroke::new(1.6_f32, TEAL),
            ));
        }
        let row = layout.response;
        row.widget_info(|| {
            egui::WidgetInfo::selected(
                egui::WidgetType::SelectableLabel,
                row.enabled(),
                active,
                &label,
            )
        });
        let row = row.on_hover_text(label);
        if draggable {
            row.on_hover_cursor(egui::CursorIcon::Grab)
        } else {
            row
        }
    })
    .inner
}

enum NameAction {
    New,
    Copy,
    Rename(String),
}

impl NameAction {
    fn title(&self) -> &'static str {
        match self {
            Self::New => "New sequence",
            Self::Copy => "Save as",
            Self::Rename(_) => "Rename sequence",
        }
    }
}

enum ScanAction {
    Locate,
    Shuffle,
}

enum Dialog {
    Scanning {
        action: ScanAction,
        receiver: Receiver<Result<ImageScan, String>>,
    },
    Locate {
        folders: Vec<MissingFolder>,
        message: Option<String>,
    },
    Name {
        action: NameAction,
        name: String,
        error: Option<String>,
        focus: bool,
    },
    Delete {
        id: String,
        name: String,
        error: Option<String>,
    },
}

struct SequenceDrag(String);

struct Stillframe {
    workspace: Workspace,
    last_list_active: Option<String>,
    gallery: Gallery,
    gallery_images: Vec<state::Image>,
    images: ImageCache,
    settings_dir: PathBuf,
    window: WindowState,
    saved_window: WindowState,
    window_changed: Option<Instant>,
    icon: Option<Arc<egui::IconData>>,
    drop_target: Option<ExplorerDropTarget>,
    initialized: bool,
    dialog: Option<Dialog>,
    notice: Option<String>,
    explorer_error_sender: Sender<String>,
    explorer_errors: Receiver<String>,
    status: String,
    player: Option<Player>,
    player_monitor: Option<egui::Rect>,
    wake_guard: Option<DisplayWakeGuard>,
}

impl Stillframe {
    fn new(
        workspace: Workspace,
        window: WindowState,
        settings_dir: PathBuf,
        icon: Option<Arc<egui::IconData>>,
    ) -> Self {
        let notice = workspace
            .warning
            .clone()
            .or_else(|| missing_notice(workspace.missing_count()));
        let gallery_images = workspace.ordered_images().cloned().collect();
        let (explorer_error_sender, explorer_errors) = mpsc::channel();
        Self {
            workspace,
            last_list_active: None,
            gallery: Gallery::default(),
            gallery_images,
            images: ImageCache::default(),
            settings_dir,
            window,
            saved_window: window,
            window_changed: None,
            icon,
            drop_target: None,
            initialized: false,
            dialog: None,
            notice,
            explorer_error_sender,
            explorer_errors,
            status: "Ready".into(),
            player: None,
            player_monitor: None,
            wake_guard: None,
        }
    }

    fn refresh_gallery(&mut self) {
        self.gallery_images = self.workspace.ordered_images().cloned().collect();
    }

    fn saved(&mut self, result: Result<(), String>) {
        match result {
            Ok(()) => self.status = "Saved locally".into(),
            Err(error) => self.notice = Some(error),
        }
    }

    fn import_files(&mut self, paths: &[PathBuf], before: Option<&str>) {
        match self.workspace.import(paths, before) {
            Ok(report) => {
                self.refresh_gallery();
                self.status = format!("{} added", report.added);
                if report.skipped != 0 {
                    self.status
                        .push_str(&format!(" · {} skipped", report.skipped));
                }
            }
            Err(error) => self.notice = Some(error),
        }
    }

    fn choose_files(&mut self, frame: &eframe::Frame) {
        if let Some(paths) = rfd::FileDialog::new()
            .set_parent(frame)
            .add_filter(
                "Images",
                &["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif"],
            )
            .pick_files()
        {
            self.import_files(&paths, None);
        }
    }

    fn scan_images(&mut self, ctx: &egui::Context, action: ScanAction) {
        // Checking disconnected drives can take time. Keep the organizer responsive.
        let workspace = self.workspace.clone();
        let (sender, receiver) = mpsc::channel();
        let ctx = ctx.clone();
        match thread::Builder::new().spawn(move || {
            let _ = sender.send(workspace.scan_images());
            ctx.request_repaint_of(egui::ViewportId::ROOT);
        }) {
            Ok(_) => self.dialog = Some(Dialog::Scanning { action, receiver }),
            Err(error) => self.notice = Some(format!("Could not check image locations. {error}")),
        }
    }

    fn locate_dialog(
        &mut self,
        ui: &mut egui::Ui,
        folders: &mut Vec<MissingFolder>,
        message: &mut Option<String>,
        choose_folder: impl FnOnce() -> Option<PathBuf>,
    ) -> bool {
        ui.set_width(460.0);
        ui.heading("Locate missing images");
        if !folders.is_empty() {
            ui.label("Choose where you moved the images. Stillframe matches filenames in this slideshow and all saved sequences. Only missing links change.");
            ui.add_space(4.0);
            let mut chosen = None;
            egui::ScrollArea::vertical()
                .max_height(245.0)
                .show(ui, |ui| {
                    for (index, folder) in folders.iter().enumerate() {
                        ui.separator();
                        ui.add(
                            egui::Label::new(
                                RichText::new(folder.path.display().to_string()).strong(),
                            )
                            .wrap(),
                        );
                        ui.horizontal(|ui| {
                            ui.label(
                                RichText::new(format!("{} missing", image_count(folder.count)))
                                    .color(MUTED),
                            );
                            ui.with_layout(
                                egui::Layout::right_to_left(egui::Align::Center),
                                |ui| {
                                    if ui.add(primary_button("Choose folder…")).clicked() {
                                        chosen = Some(index);
                                    }
                                },
                            );
                        });
                    }
                });
            if let Some(index) = chosen
                && let Some(new) = choose_folder()
            {
                *message = Some(self.relink_images(folders, index, &new));
            }
        }
        if let Some(message) = message {
            ui.label(message.as_str());
        } else if folders.is_empty() {
            ui.label("No missing images found.");
        }
        ui.separator();
        ui.button("Close").clicked()
    }

    fn relink_images(
        &mut self,
        folders: &mut Vec<MissingFolder>,
        index: usize,
        new: &Path,
    ) -> String {
        let report = match self.workspace.relink_folder(&folders[index].path, new) {
            Ok(report) => report,
            Err(error) => return error,
        };
        let mut message = if report.images > 0 {
            self.refresh_gallery();
            self.notice = missing_notice(self.workspace.missing_count());
            self.status = format!("Relinked {}", image_count(report.images));
            let scope = match report.sequences {
                0 => "this slideshow".to_owned(),
                1 => "1 saved sequence".to_owned(),
                n => format!("{n} saved sequences"),
            };
            format!("{} in {scope}.", self.status)
        } else {
            "No links changed.".to_owned()
        };
        if report.remaining == 0 {
            folders.remove(index);
        } else {
            folders[index].count = report.remaining;
            message.push_str(&format!(
                " {} still missing. Check that the folder contains the original filenames. Duplicates are skipped.",
                image_count(report.remaining)
            ));
        }
        message
    }

    fn show_image_in_explorer(&mut self, path: PathBuf, ctx: &egui::Context) {
        let errors = self.explorer_error_sender.clone();
        let ctx = ctx.clone();
        if let Err(error) = thread::Builder::new().spawn(move || {
            if let Err(error) = platform::show_in_explorer(&path) {
                let _ = errors.send(error);
                ctx.request_repaint_of(egui::ViewportId::ROOT);
            }
        }) {
            self.notice = Some(format!("Could not open File Explorer: {error}"));
        }
    }

    fn start_player(&mut self, player: Player, frame: &eframe::Frame, ctx: &egui::Context) {
        self.player_monitor = platform::monitor_rect(frame, ctx);
        match DisplayWakeGuard::new() {
            Ok(guard) => self.wake_guard = Some(guard),
            Err(error) => self.notice = Some(error),
        }
        self.images.reset_full_playback();
        self.player = Some(player);
    }

    fn select_sequence(&mut self, id: &str) {
        match self.workspace.select_sequence(id) {
            Ok(missing) => {
                self.refresh_gallery();
                self.gallery.reset_scroll();
                self.status = "Saved sequence loaded".into();
                self.notice = missing_notice(missing);
            }
            Err(error) => self.notice = Some(error),
        }
    }

    fn player_window(&mut self, ctx: &egui::Context) {
        let Some(player) = &mut self.player else {
            return;
        };
        let mut viewport = egui::ViewportBuilder::default()
            .with_title(player.title())
            .with_decorations(false)
            .with_drag_and_drop(false)
            .with_taskbar(false)
            .with_inner_size([240.0, 160.0]);
        if let Some(icon) = &self.icon {
            viewport = viewport.with_icon(icon.clone());
        }
        if let Some(monitor) = self.player_monitor {
            // Place the initial window before asking Windows to fullscreen it.
            viewport = viewport.with_position(monitor.center() - egui::vec2(120.0, 80.0));
        }
        let closed = ctx.show_viewport_immediate(
            egui::ViewportId::from_hash_of("stillframe-player"),
            viewport,
            |ctx, _| player.show(ctx, &mut self.images),
        );
        if closed {
            self.player = None;
            self.wake_guard = None;
            self.images.reset_full_playback();
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
            ctx.request_repaint();
        }
    }

    fn saved_sequence_list(&mut self, ui: &mut egui::Ui) -> Option<String> {
        let reveal_active = self.last_list_active != self.workspace.active_sequence_id;
        if reveal_active {
            self.last_list_active
                .clone_from(&self.workspace.active_sequence_id);
        }
        if self.workspace.sequences.is_empty() {
            ui.label(RichText::new("No saved sequences yet").color(MUTED));
            return None;
        }

        let draggable = self.workspace.sequences.len() > 1;
        let (selected, reorder) = ui
            .scope(|ui| {
                ui.spacing_mut().scroll.floating = false;
                egui::ScrollArea::vertical()
                    .id_salt("saved-sequence-list")
                    .min_scrolled_height(SEQUENCE_ROW_HEIGHT)
                    .auto_shrink([false, true])
                    .show_viewport(ui, |ui, viewport| {
                        ui.spacing_mut().item_spacing.y = SEQUENCE_ROW_GAP;
                        let pointer = ui.ctx().pointer_interact_pos();
                        let mut selected = None;
                        let mut insertion = None;
                        let mut rows = egui::Rect::NOTHING;
                        for sequence in &self.workspace.sequences {
                            let active =
                                self.workspace.active_sequence_id.as_ref() == Some(&sequence.id);
                            let row = saved_sequence_row(ui, sequence, active, draggable);
                            if (active && reveal_active) || row.gained_focus() {
                                row.scroll_to_me(None);
                            }
                            if row.clicked() {
                                selected = Some(sequence.id.clone());
                            }
                            if row.drag_started_by(egui::PointerButton::Primary) {
                                egui::DragAndDrop::set_payload(
                                    ui.ctx(),
                                    SequenceDrag(sequence.id.clone()),
                                );
                            }
                            rows = rows.union(row.rect);
                            if insertion.is_none()
                                && pointer.is_some_and(|pos| pos.y < row.rect.center().y)
                            {
                                insertion =
                                    Some((&sequence.id, row.rect.top() - SEQUENCE_ROW_GAP / 2.0));
                            }
                        }

                        let ctx = ui.ctx();
                        let Some(dragged) = egui::DragAndDrop::payload::<SequenceDrag>(ctx) else {
                            return (selected, None);
                        };
                        if !ui.is_enabled() || !ui.input(|input| input.focused) {
                            egui::DragAndDrop::clear_payload(ctx);
                            return (selected, None);
                        }
                        let visible = rows.intersect(ui.clip_rect());
                        let Some(pointer) = pointer.filter(|pos| visible.contains(*pos)) else {
                            return (selected, None);
                        };

                        let (before, y) =
                            insertion.map_or((None, rows.bottom()), |(id, y)| (Some(id), y));
                        let y = y.clamp(visible.top(), visible.bottom());
                        ui.painter()
                            .hline(visible.x_range(), y, egui::Stroke::new(2.0_f32, TEAL));
                        ctx.set_cursor_icon(egui::CursorIcon::Grabbing);
                        if ui.input(|input| {
                            input.pointer.button_released(egui::PointerButton::Primary)
                        }) {
                            egui::DragAndDrop::clear_payload(ctx);
                            return (selected, Some((dragged, before.cloned())));
                        }

                        let edge = 24.0_f32.min(visible.height() * 0.25);
                        let delta = if pointer.y < visible.top() + edge && viewport.top() > 0.0 {
                            visible.top() + edge - pointer.y
                        } else if pointer.y > visible.bottom() - edge
                            && viewport.bottom() < rows.height()
                        {
                            visible.bottom() - edge - pointer.y
                        } else {
                            0.0
                        };
                        if delta != 0.0 {
                            ui.scroll_with_delta_animation(
                                egui::vec2(0.0, delta * 0.5),
                                egui::style::ScrollAnimation::none(),
                            );
                            ctx.request_repaint_after(Duration::from_millis(16));
                        }
                        (selected, None)
                    })
                    .inner
            })
            .inner;
        if let Some((dragged, before)) = reorder {
            let result = self.workspace.move_sequence(&dragged.0, before.as_deref());
            self.saved(result);
        }
        selected
    }

    fn sidebar(&mut self, ctx: &egui::Context, frame: &eframe::Frame, enabled: bool) {
        egui::SidePanel::left("settings")
            .exact_width(235.0)
            .resizable(false)
            .frame(
                egui::Frame::new()
                    .fill(Color32::from_rgb(239, 246, 241))
                    .inner_margin(18),
            )
            .show(ctx, |ui| {
                if !enabled {
                    ui.disable();
                }
                egui::ScrollArea::vertical().show(ui, |ui| {
                    ui.label(RichText::new("Stillframe").size(27.0).strong());
                    ui.add_space(12.0);
                    if ui
                        .add_sized([ui.available_width(), 38.0], primary_button("Add images"))
                        .clicked()
                    {
                        self.choose_files(frame);
                    }
                    ui.label(
                        RichText::new("JPG, PNG, WebP, GIF, BMP, AVIF")
                            .small()
                            .color(MUTED),
                    );
                    if ui
                        .add_sized(
                            [ui.available_width(), 30.0],
                            egui::Button::new("Locate missing images"),
                        )
                        .on_hover_text("Find a moved folder for all saved sequences")
                        .clicked()
                    {
                        self.scan_images(ctx, ScanAction::Locate);
                    }
                    ui.separator();

                    ui.label(RichText::new("Saved sequences").strong());
                    ui.horizontal(|ui| {
                        for action in [NameAction::New, NameAction::Copy] {
                            if ui.button(action.title()).clicked() {
                                self.dialog = Some(Dialog::Name {
                                    action,
                                    name: String::new(),
                                    error: None,
                                    focus: true,
                                });
                            }
                        }
                    });

                    if let Some(id) = self.saved_sequence_list(ui) {
                        self.select_sequence(&id);
                        ctx.request_repaint();
                    }
                });
            });
    }

    fn organizer_top_bar(&mut self, ctx: &egui::Context, enabled: bool) {
        egui::TopBottomPanel::top("organizer-toolbar")
            .show_separator_line(false)
            .frame(egui::Frame::new().fill(PAPER).inner_margin(egui::Margin {
                left: 18,
                right: 18,
                top: 18,
                bottom: 8,
            }))
            .show(ctx, |ui| {
                if !enabled {
                    ui.disable();
                }
                ui.horizontal(|ui| {
                    ui.label(RichText::new("Images").size(24.0).strong());
                    notice_badge(ui, &self.gallery_images.len().to_string());
                    ui.allocate_ui_with_layout(
                        egui::vec2(ui.available_width(), 30.0),
                        egui::Layout::right_to_left(egui::Align::Center),
                        |ui| {
                            ui.label(RichText::new(&self.status).small().color(MUTED));
                        },
                    );
                });
                let active = self.workspace.sequences.iter().find(|sequence| {
                    Some(&sequence.id) == self.workspace.active_sequence_id.as_ref()
                });
                let active_name =
                    active.map_or("Unnamed sequence", |sequence| sequence.name.as_str());
                ui.label(RichText::new(active_name).color(MUTED));

                let mut settings = self.workspace.settings;
                let (settings_changed, rename, delete) = ui
                    .horizontal_wrapped(|ui| {
                        let duration_changed = ui
                            .horizontal(|ui| {
                                let label = ui.label("Time per image");
                                ui.add(
                                    egui::DragValue::new(&mut settings.duration_seconds)
                                        .range(1.0..=3600.0)
                                        .speed(0.25)
                                        .max_decimals(6)
                                        .suffix(" seconds"),
                                )
                                .labelled_by(label.id)
                                .changed()
                            })
                            .inner;
                        let repeat_changed = ui
                            .checkbox(&mut settings.repeat, "Repeat slideshow")
                            .changed();
                        ui.separator();
                        let rename = ui
                            .add_enabled(
                                !self.workspace.sequences.is_empty(),
                                egui::Button::new("Rename"),
                            )
                            .clicked();
                        let delete = ui
                            .add_enabled(
                                active.is_some(),
                                egui::Button::new("Delete saved sequence"),
                            )
                            .clicked();
                        (duration_changed || repeat_changed, rename, delete)
                    })
                    .inner;

                if rename && let Some(sequence) = active.or(self.workspace.sequences.first()) {
                    self.dialog = Some(Dialog::Name {
                        action: NameAction::Rename(sequence.id.clone()),
                        name: sequence.name.clone(),
                        error: None,
                        focus: true,
                    });
                } else if delete && let Some(sequence) = active {
                    self.dialog = Some(Dialog::Delete {
                        id: sequence.id.clone(),
                        name: sequence.name.clone(),
                        error: None,
                    });
                }
                if settings_changed {
                    let result = self.workspace.set_settings(settings);
                    self.saved(result);
                }
            });
    }

    fn organizer(&mut self, ctx: &egui::Context, frame: &eframe::Frame, enabled: bool) {
        self.sidebar(ctx, frame, enabled);
        self.organizer_top_bar(ctx, enabled);
        egui::TopBottomPanel::bottom("launch")
            .frame(
                egui::Frame::new()
                    .fill(Color32::WHITE)
                    .inner_margin(egui::Margin::symmetric(18, 12)),
            )
            .show(ctx, |ui| {
                if !enabled {
                    ui.disable();
                }
                ui.horizontal_centered(|ui| {
                    let count = self.gallery_images.len();
                    let can_shuffle = !self.workspace.ordered_ids.is_empty()
                        || self.workspace.sequences.iter().any(|s| !s.file_paths.is_empty());
                    ui.vertical(|ui| {
                        let total = count as f64 * self.workspace.settings.duration_seconds;
                        let title = if count == 0 && can_shuffle {
                            "No images in this gallery".into()
                        } else if count == 0 {
                            "Add images to start".into()
                        } else {
                            format!("{} in gallery · {} per pass", image_count(count), runtime_label(total))
                        };
                        ui.label(RichText::new(title).strong());
                        ui.label(
                            RichText::new("Esc exits · Space pauses · ← / → navigates")
                                .small()
                                .color(MUTED),
                        );
                    });
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui
                            .add_enabled(count != 0, primary_button("Launch slideshow"))
                            .clicked()
                        {
                            let paths = self
                                .gallery_images
                                .iter()
                                .map(|image| image.path.clone())
                                .collect();
                            self.start_player(
                                Player::slideshow(paths, self.workspace.settings),
                                frame,
                                ctx,
                            );
                        }
                        if ui
                            .add_enabled(can_shuffle, egui::Button::new("Shuffle all sequences"))
                            .on_hover_text("Play each image from this gallery and all saved sequences once per pass in random order.")
                            .clicked()
                        {
                            self.scan_images(ctx, ScanAction::Shuffle);
                        }
                    });
                });
            });

        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(PAPER).inner_margin(egui::Margin {
                left: 18,
                right: 18,
                top: 0,
                bottom: 18,
            }))
            .show(ctx, |ui| {
                if !enabled {
                    ui.disable();
                }
                ui.horizontal_wrapped(|ui| {
                    let mut settings = self.workspace.settings;
                    ui.label("Thumbnail size");
                    if ui
                        .add(
                            egui::Slider::new(&mut settings.thumbnail_size, 160..=360)
                                .suffix(" px"),
                        )
                        .changed()
                    {
                        let result = self.workspace.set_settings(settings);
                        self.saved(result);
                    }
                    if ui
                        .add_enabled(
                            !self.workspace.images.is_empty(),
                            egui::Button::new("Reset order"),
                        )
                        .on_hover_text("Restore all imported images in filename order")
                        .clicked()
                    {
                        let result = self.workspace.reset_order();
                        self.saved(result);
                        self.refresh_gallery();
                    }
                });
                if let Some(notice) = self.notice.clone() {
                    egui::Frame::new()
                        .fill(Color32::from_rgb(251, 238, 214))
                        .inner_margin(8)
                        .corner_radius(6)
                        .show(ui, |ui| {
                            if ui
                                .horizontal_wrapped(|ui| {
                                    ui.label(notice);
                                    ui.small_button("Dismiss").clicked()
                                })
                                .inner
                            {
                                self.notice = None;
                            }
                        });
                }
                if !self.gallery_images.is_empty() {
                    ui.label(
                        RichText::new(
                            "Drop to insert · Drag to reorder · Double-click to preview · Right-click for file location",
                        )
                        .small()
                        .color(MUTED),
                    );
                }

                let drag_hover = self
                    .drop_target
                    .as_ref()
                    .and_then(ExplorerDropTarget::hover);
                let drop = self
                    .drop_target
                    .as_ref()
                    .and_then(ExplorerDropTarget::take_drop);
                let response = self.gallery.show(
                    ui,
                    &self.gallery_images,
                    &mut self.images,
                    self.workspace.settings.thumbnail_size,
                    drag_hover,
                    drop.as_ref().map(|drop| drop.position),
                );
                if let Some(drop) = drop {
                    self.import_files(&drop.paths, response.drop_before.as_deref());
                }
                match response.action {
                    Some(GalleryAction::Browse) => self.choose_files(frame),
                    Some(GalleryAction::Preview(index)) => {
                        let paths = self
                            .gallery_images
                            .iter()
                            .map(|image| image.path.clone())
                            .collect();
                        self.start_player(Player::preview(paths, index), frame, ctx);
                    }
                    Some(GalleryAction::ShowInExplorer(path)) => {
                        self.show_image_in_explorer(path, ctx);
                    }
                    Some(GalleryAction::Remove(id)) => match self.workspace.remove_image(&id) {
                        Ok(()) => {
                            self.refresh_gallery();
                            self.status = "Removed from sequence".into();
                        }
                        Err(error) => self.notice = Some(error),
                    },
                    Some(GalleryAction::Move { id, before }) => {
                        let result = self.workspace.move_image(&id, before.as_deref());
                        self.saved(result);
                        self.refresh_gallery();
                    }
                    None => (),
                }
            });
    }

    fn show_dialog(&mut self, ctx: &egui::Context, frame: &eframe::Frame) {
        let Some(mut dialog) = self.dialog.take() else {
            return;
        };
        if let Dialog::Scanning { action, receiver } = &dialog {
            match receiver.try_recv() {
                Ok(Ok(scan)) if matches!(action, ScanAction::Shuffle) => {
                    let paths = scan.into_available_paths();
                    if paths.is_empty() {
                        self.notice = Some(
                            "No images are available to shuffle. Use Locate missing images to check their folders.".into(),
                        );
                        ctx.request_repaint();
                    } else {
                        self.start_player(
                            Player::shuffled(paths, self.workspace.settings),
                            frame,
                            ctx,
                        );
                    }
                    return;
                }
                Ok(Ok(scan)) => {
                    self.workspace.apply_scan(&scan);
                    // Old thumbnails can include failed loads from a disconnected drive.
                    self.images = ImageCache::default();
                    self.refresh_gallery();
                    self.notice = missing_notice(self.workspace.missing_count());
                    dialog = Dialog::Locate {
                        folders: scan.folders,
                        message: None,
                    }
                }
                Ok(Err(error)) => {
                    self.notice = Some(error);
                    return;
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.notice = Some("Could not finish checking image locations.".into());
                    return;
                }
                Err(mpsc::TryRecvError::Empty) => {}
            }
        }
        let response = egui::Modal::new(egui::Id::new("sequence-dialog")).show(ctx, |ui| {
            ui.set_width(320.0);
            match &mut dialog {
                Dialog::Scanning { .. } => {
                    ui.horizontal(|ui| {
                        ui.spinner();
                        ui.label("Checking image locations…");
                    });
                    ui.button("Cancel").clicked()
                }
                Dialog::Locate { folders, message } => {
                    self.locate_dialog(ui, folders, message, || {
                        rfd::FileDialog::new()
                            .set_parent(frame)
                            .set_title("Choose the new folder containing the images")
                            .pick_folder()
                    })
                }
                Dialog::Name {
                    action,
                    name,
                    error,
                    focus,
                } => {
                    ui.heading(action.title());
                    if let NameAction::Rename(id) = action
                        && self.workspace.sequences.len() > 1
                        && let Some(current) = self
                            .workspace
                            .sequences
                            .iter()
                            .find(|sequence| &sequence.id == id)
                    {
                        ui.label("Saved sequence");
                        let mut target = current;
                        egui::ComboBox::from_id_salt("rename-target")
                            .selected_text(&current.name)
                            .width(ui.available_width() - 12.0)
                            .truncate()
                            .show_ui(ui, |ui| {
                                for sequence in &self.workspace.sequences {
                                    if ui
                                        .selectable_label(sequence.id == current.id, &sequence.name)
                                        .clicked()
                                    {
                                        target = sequence;
                                    }
                                }
                            });
                        if target.id != current.id {
                            id.clone_from(&target.id);
                            name.clone_from(&target.name);
                            *error = None;
                            *focus = true;
                        }
                    }
                    ui.label("Sequence name");
                    let edit =
                        ui.add(egui::TextEdit::singleline(name).desired_width(f32::INFINITY));
                    if *focus {
                        edit.request_focus();
                        *focus = false;
                    }
                    if let Some(error) = error {
                        ui.colored_label(Color32::from_rgb(155, 55, 45), error.as_str());
                    }
                    ui.horizontal(|ui| {
                        let cancel = ui.button("Cancel").clicked();
                        let confirm = ui.add(primary_button(action.title())).clicked()
                            || (edit.lost_focus()
                                && ui.input(|input| input.key_pressed(egui::Key::Enter)));
                        if confirm {
                            let result = match action {
                                NameAction::New => self.workspace.create_sequence(name),
                                NameAction::Copy => self.workspace.save_as(name),
                                NameAction::Rename(id) => self.workspace.rename_sequence(id, name),
                            };
                            match result {
                                Ok(()) => {
                                    if matches!(action, NameAction::Rename(_)) {
                                        self.status = "Sequence renamed".into();
                                    } else {
                                        self.refresh_gallery();
                                        self.gallery.reset_scroll();
                                        self.notice =
                                            missing_notice(self.workspace.missing_count());
                                        self.status = "Sequence saved".into();
                                    }
                                    return true;
                                }
                                Err(message) => *error = Some(message),
                            }
                        }
                        cancel
                    })
                    .inner
                }
                Dialog::Delete { id, name, error } => {
                    ui.heading("Delete saved sequence?");
                    ui.label(format!(
                        "Delete {name}? Your original images stay in place."
                    ));
                    if let Some(error) = error {
                        ui.colored_label(Color32::from_rgb(155, 55, 45), error.as_str());
                    }
                    ui.horizontal(|ui| {
                        let cancel = ui.button("Cancel").clicked();
                        if ui.button("Delete sequence").clicked() {
                            match self.workspace.delete_sequence(id) {
                                Ok(()) => {
                                    self.status = "Saved sequence deleted".into();
                                    return true;
                                }
                                Err(message) => *error = Some(message),
                            }
                        }
                        cancel
                    })
                    .inner
                }
            }
        });
        if !response.inner && !response.should_close() {
            self.dialog = Some(dialog);
        }
    }

    fn track_window(&mut self, ctx: &egui::Context) {
        let current = ctx.input(|input| {
            let viewport = input.viewport();
            if viewport.minimized == Some(true) {
                return self.window;
            }
            let mut current = self.window;
            current.maximized = viewport.maximized.unwrap_or(current.maximized);
            if !current.maximized
                && let Some(rect) = viewport.inner_rect
            {
                current.width = rect.width().round() as u32;
                current.height = rect.height().round() as u32;
            }
            current
        });
        if current != self.window {
            self.window = current;
            self.window_changed = Some(Instant::now());
        }
        if let Some(changed) = self.window_changed {
            let wait = Duration::from_millis(250).saturating_sub(changed.elapsed());
            if wait.is_zero() || ctx.input(|input| input.viewport().close_requested()) {
                self.window_changed = None;
                self.save_window();
            } else {
                ctx.request_repaint_after(wait);
            }
        }
    }

    fn save_window(&mut self) {
        if self.window != self.saved_window {
            match self.window.save(&self.settings_dir) {
                Ok(()) => self.saved_window = self.window,
                Err(error) => self.notice = Some(error),
            }
        }
    }
}

impl eframe::App for Stillframe {
    fn update(&mut self, ctx: &egui::Context, frame: &mut eframe::Frame) {
        if let Some(error) = self.explorer_errors.try_iter().last() {
            self.notice = Some(error);
        }
        if !self.initialized {
            self.initialized = true;
            match ExplorerDropTarget::install(frame, ctx) {
                Ok(target) => self.drop_target = Some(target),
                Err(error) => self.notice = Some(error),
            }
            if let Some(area) = platform::work_area(frame, ctx) {
                let fitted = self.window.fit(area.width() as u32, area.height() as u32);
                if fitted != self.window && !self.window.maximized {
                    ctx.send_viewport_cmd(egui::ViewportCommand::InnerSize(egui::vec2(
                        fitted.width as f32,
                        fitted.height as f32,
                    )));
                }
            }
        }

        let enabled = self.player.is_none() && self.dialog.is_none();
        if let Some(target) = &self.drop_target {
            target.set_enabled(enabled);
        }
        self.organizer(ctx, frame, enabled);
        self.show_dialog(ctx, frame);
        self.player_window(ctx);
        self.track_window(ctx);
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        self.drop_target = None;
        self.wake_guard = None;
        self.save_window();
    }
}

fn image_count(count: usize) -> String {
    if count == 1 {
        "1 image".into()
    } else {
        format!("{count} images")
    }
}

fn missing_notice(count: usize) -> Option<String> {
    (count > 0).then(|| {
        format!(
            "{} missing. Use Locate missing images to choose a new folder.",
            image_count(count)
        )
    })
}

fn runtime_label(total: f64) -> String {
    let seconds = total.round().max(1.0) as u64;
    if seconds < 60 {
        format!("{seconds}s")
    } else if seconds < 3600 {
        format!("{}m {:02}s", seconds / 60, seconds % 60)
    } else {
        format!("{}h {:02}m", seconds / 3600, (seconds / 60) % 60)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn click_button_at_minimum_size(
        ctx: &egui::Context,
        label: &str,
        mut draw: impl FnMut(&egui::Context),
    ) {
        let mut render = |events| {
            let input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(900.0, 640.0),
                )),
                events,
                ..Default::default()
            };
            ctx.run(input, &mut draw)
        };
        let _ = render(vec![]);
        let output = render(vec![]);
        let pos = output
            .shapes
            .iter()
            .find_map(|shape| match &shape.shape {
                egui::Shape::Text(text) if text.galley.text() == label => {
                    Some(text.visual_bounding_rect().center())
                }
                _ => None,
            })
            .unwrap_or_else(|| panic!("Missing button: {label}"));
        for pressed in [true, false] {
            let _ = render(vec![
                egui::Event::PointerMoved(pos),
                egui::Event::PointerButton {
                    pos,
                    button: egui::PointerButton::Primary,
                    pressed,
                    modifiers: egui::Modifiers::NONE,
                },
            ]);
        }
    }

    #[test]
    fn shuffle_plays_other_sequences_with_an_empty_active_gallery() {
        let folder = tempfile::tempdir().unwrap();
        let settings_dir = folder.path().to_owned();
        let path = settings_dir.join("photo.png");
        image::RgbImage::new(1, 1).save(&path).unwrap();
        let mut workspace = Workspace::load(settings_dir.clone()).unwrap();
        workspace.import(&[path], None).unwrap();
        workspace.save_as("Photos").unwrap();
        workspace.create_sequence("Empty").unwrap();
        let selected = workspace.active_sequence_id.clone();
        let mut app = Stillframe::new(workspace, WindowState::default(), settings_dir, None);
        let ctx = egui::Context::default();
        configure_style(&ctx);
        let frame = eframe::Frame::_new_kittest();
        let label = "Shuffle all sequences";
        click_button_at_minimum_size(&ctx, label, |ctx| app.organizer(ctx, &frame, true));

        let deadline = Instant::now() + Duration::from_secs(5);
        while app.dialog.is_some() {
            assert!(Instant::now() < deadline, "Image scan did not finish");
            let _ = ctx.run(Default::default(), |ctx| app.show_dialog(ctx, &frame));
        }
        assert!(app.player.as_ref().unwrap().title().ends_with(label));
        assert!(app.gallery_images.is_empty());
        assert_eq!(app.workspace.active_sequence_id, selected);
    }

    #[test]
    fn choosing_a_folder_in_the_dialog_refreshes_the_gallery_and_shared_sequences() {
        let settings = tempfile::tempdir().unwrap();
        let old = tempfile::tempdir().unwrap();
        let new = tempfile::tempdir().unwrap();
        let path = old.path().join("photo.png");
        fs::write(&path, b"fixture").unwrap();
        let mut workspace = Workspace::load(settings.path().to_owned()).unwrap();
        workspace.import(std::slice::from_ref(&path), None).unwrap();
        workspace.save_as("First").unwrap();
        workspace.save_as("Second").unwrap();
        let moved = new.path().join("photo.png");
        fs::rename(path, &moved).unwrap();
        let workspace = Workspace::load(settings.path().to_owned()).unwrap();
        let mut folders = workspace.scan_images().unwrap().folders;
        let mut app = Stillframe::new(
            workspace,
            WindowState::default(),
            settings.path().to_owned(),
            None,
        );
        assert!(app.gallery_images.is_empty());
        assert!(app.notice.is_some());

        let ctx = egui::Context::default();
        configure_style(&ctx);
        let mut message = None;
        click_button_at_minimum_size(&ctx, "Choose folder…", |ctx| {
            egui::Modal::new(egui::Id::new("locate-test")).show(ctx, |ui| {
                app.locate_dialog(ui, &mut folders, &mut message, || {
                    Some(new.path().to_owned())
                });
            });
        });
        assert!(folders.is_empty());
        assert!(app.notice.is_none());
        assert_eq!(app.gallery_images.len(), 1);
        assert_eq!(
            fs::canonicalize(&app.gallery_images[0].path).unwrap(),
            fs::canonicalize(moved).unwrap()
        );
        assert_eq!(
            message.as_deref(),
            Some("Relinked 1 image in 2 saved sequences.")
        );
    }

    #[test]
    fn sequence_rows_select_on_click_and_reorder_only_when_dropped_in_the_list() {
        let folder = tempfile::tempdir().unwrap();
        let settings_dir = folder.path().to_owned();
        let mut workspace = Workspace::load(settings_dir.clone()).unwrap();
        for name in ["First", "Second", "Third"] {
            workspace.create_sequence(name).unwrap();
        }
        let selected_id = workspace.sequences[1].id.clone();
        let mut app = Stillframe::new(workspace, WindowState::default(), settings_dir, None);
        let ctx = egui::Context::default();
        configure_style(&ctx);

        let row_step = SEQUENCE_ROW_HEIGHT + SEQUENCE_ROW_GAP;
        let first = egui::pos2(60.0, SEQUENCE_ROW_HEIGHT / 2.0);
        let second = first + egui::vec2(0.0, row_step);
        let last_lower_half = first + egui::vec2(0.0, row_step * 2.0 + 8.0);
        let outside = first + egui::vec2(0.0, row_step * 4.0);
        let mut frame = |pos, pressed| {
            let mut events = vec![egui::Event::PointerMoved(pos)];
            if let Some(pressed) = pressed {
                events.push(egui::Event::PointerButton {
                    pos,
                    button: egui::PointerButton::Primary,
                    pressed,
                    modifiers: egui::Modifiers::NONE,
                });
            }
            let input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    egui::vec2(240.0, 300.0),
                )),
                events,
                ..Default::default()
            };
            let _ = ctx.run(input, |ctx| {
                egui::CentralPanel::default()
                    .frame(egui::Frame::NONE)
                    .show(ctx, |ui| {
                        if let Some(id) = app.saved_sequence_list(ui) {
                            app.select_sequence(&id);
                        }
                    });
            });
        };

        frame(first, None);
        frame(second, Some(true));
        frame(second, Some(false));
        frame(first, Some(true));
        frame(last_lower_half, None);
        frame(last_lower_half, Some(false));
        frame(second, Some(true));
        frame(outside, None);
        frame(outside, Some(false));

        let names: Vec<_> = app
            .workspace
            .sequences
            .iter()
            .map(|sequence| sequence.name.as_str())
            .collect();
        assert_eq!(names, ["Second", "Third", "First"]);
        assert_eq!(app.workspace.active_sequence_id, Some(selected_id));
    }
}
