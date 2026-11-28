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
use std::time::{Duration, Instant};

use eframe::egui::{self, Color32, RichText};

use gallery::{Gallery, GalleryAction};
use media::ImageCache;
use platform::{DisplayWakeGuard, ExplorerDropTarget};
use player::Player;
use state::{WindowState, Workspace};

const SETTINGS_FILES: [&str; 3] = [
    "slideshow-session.json",
    "saved-sequences.json",
    "window-state.json",
];
const INK: Color32 = Color32::from_rgb(25, 45, 61);
const MUTED: Color32 = Color32::from_rgb(88, 109, 115);
const TEAL: Color32 = Color32::from_rgb(33, 124, 114);
const SEQUENCE_ROW_HEIGHT: f32 = 32.0;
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
        include_bytes!("../../assets/icon.ico"),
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
) -> egui::Response {
    let count = sequence.file_paths.len();
    let count = if count == 1 {
        "1 image".to_owned()
    } else {
        format!("{count} images")
    };
    let label = if active {
        format!("{}, {count}, active", sequence.name)
    } else {
        format!("{}, {count}", sequence.name)
    };

    ui.push_id(&sequence.id, |ui| {
        let marker = egui::Id::new("active-sequence-marker");
        let mut button = egui::Button::selectable(
            active,
            (egui::Atom::custom(marker, [11.0, 11.0]), &sequence.name),
        )
        .min_size(egui::vec2(ui.available_width(), SEQUENCE_ROW_HEIGHT))
        .truncate()
        .right_text(RichText::new(&count).small().color(MUTED));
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
        row.on_hover_text(label)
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

enum Dialog {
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
        let notice = workspace.warning.clone();
        let gallery_images = workspace.ordered_images().cloned().collect();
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
                if missing != 0 {
                    self.notice = Some(format!(
                        "Skipped {missing} unavailable image(s). The saved sequence retains those files."
                    ));
                }
            }
            Err(error) => self.notice = Some(error),
        }
    }

    fn play_saved(&mut self, id: &str, frame: &eframe::Frame, ctx: &egui::Context) {
        match self.workspace.play_sequence(id) {
            Ok((paths, settings, missing)) => {
                self.refresh_gallery();
                self.gallery.reset_scroll();
                if missing != 0 {
                    self.notice = Some(format!("Skipped {missing} unavailable image(s)."));
                }
                let player = Player::slideshow(paths, settings);
                self.start_player(player, frame, ctx);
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

    fn saved_sequence_list(&mut self, ui: &mut egui::Ui, max_height: f32) -> Option<String> {
        let reveal_active = self.last_list_active != self.workspace.active_sequence_id;
        if reveal_active {
            self.last_list_active
                .clone_from(&self.workspace.active_sequence_id);
        }
        if self.workspace.sequences.is_empty() {
            ui.label(RichText::new("No saved sequences yet").color(MUTED));
            return None;
        }

        ui.scope(|ui| {
            ui.spacing_mut().scroll.floating = false;
            egui::ScrollArea::vertical()
                .id_salt("saved-sequence-list")
                .max_height(max_height)
                .min_scrolled_height(SEQUENCE_ROW_HEIGHT)
                .auto_shrink([false, true])
                .show(ui, |ui| {
                    ui.spacing_mut().item_spacing.y = 4.0;
                    let mut selected = None;
                    for sequence in &self.workspace.sequences {
                        let active =
                            self.workspace.active_sequence_id.as_ref() == Some(&sequence.id);
                        let row = saved_sequence_row(ui, sequence, active);
                        if (active && reveal_active) || row.gained_focus() {
                            row.scroll_to_me(None);
                        }
                        if row.clicked() {
                            selected = Some(sequence.id.clone());
                        }
                    }
                    selected
                })
                .inner
        })
        .inner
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
                    ui.separator();

                    let mut settings = self.workspace.settings;
                    ui.label(RichText::new("Time per image").strong());
                    let duration_changed = ui
                        .add(
                            egui::DragValue::new(&mut settings.duration_seconds)
                                .range(1.0..=3600.0)
                                .speed(0.25)
                                .max_decimals(6)
                                .suffix(" seconds"),
                        )
                        .changed();
                    let repeat_changed = ui
                        .checkbox(&mut settings.repeat, "Repeat slideshow")
                        .changed();
                    if duration_changed || repeat_changed {
                        let result = self.workspace.set_settings(settings);
                        self.saved(result);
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

                    let spacing = ui.spacing();
                    let action_height = spacing.interact_size.y.max(
                        ui.text_style_height(&egui::TextStyle::Button)
                            + 2.0 * spacing.button_padding.y,
                    );
                    // Reserve the Play/Rename row and the Delete row below the list.
                    let actions_height = 2.0 * (action_height + spacing.item_spacing.y);
                    let list_height =
                        (ui.available_height() - actions_height).max(SEQUENCE_ROW_HEIGHT);
                    let selected = self.saved_sequence_list(ui, list_height);
                    let active =
                        self.workspace.sequences.iter().find(|item| {
                            Some(&item.id) == self.workspace.active_sequence_id.as_ref()
                        });
                    let (play, rename) = ui
                        .horizontal(|ui| {
                            let play = ui
                                .add_enabled(
                                    active.is_some_and(|item| !item.file_paths.is_empty()),
                                    egui::Button::new("Play saved"),
                                )
                                .clicked();
                            let rename = ui
                                .add_enabled(
                                    !self.workspace.sequences.is_empty(),
                                    egui::Button::new("Rename"),
                                )
                                .clicked();
                            (play, rename)
                        })
                        .inner;
                    let delete = ui
                        .add_enabled(active.is_some(), egui::Button::new("Delete saved sequence"))
                        .clicked();
                    if let Some(id) = selected {
                        self.select_sequence(&id);
                        ctx.request_repaint();
                    } else if rename {
                        if let Some(sequence) = active.or(self.workspace.sequences.first()) {
                            self.dialog = Some(Dialog::Name {
                                action: NameAction::Rename(sequence.id.clone()),
                                name: sequence.name.clone(),
                                error: None,
                                focus: true,
                            });
                        }
                    } else if let Some(sequence) = active {
                        if delete {
                            self.dialog = Some(Dialog::Delete {
                                id: sequence.id.clone(),
                                name: sequence.name.clone(),
                                error: None,
                            });
                        } else if play {
                            let id = sequence.id.clone();
                            self.play_saved(&id, frame, ctx);
                        }
                    }
                });
            });
    }

    fn organizer(&mut self, ctx: &egui::Context, frame: &eframe::Frame, enabled: bool) {
        self.sidebar(ctx, frame, enabled);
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
                    ui.vertical(|ui| {
                        let total = count as f64 * self.workspace.settings.duration_seconds;
                        let title = if count == 0 {
                            "Add images to start".into()
                        } else {
                            format!("{count} images · {} per pass", runtime_label(total))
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
                    });
                });
            });

        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(PAPER).inner_margin(18))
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
                let active_name = self
                    .workspace
                    .sequences
                    .iter()
                    .find(|item| Some(&item.id) == self.workspace.active_sequence_id.as_ref())
                    .map_or("Unnamed sequence", |sequence| sequence.name.as_str());
                ui.label(RichText::new(active_name).color(MUTED));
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
                            "Drop files to insert · Drag to reorder · Double-click to preview",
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

    fn show_dialog(&mut self, ctx: &egui::Context) {
        let Some(mut dialog) = self.dialog.take() else {
            return;
        };
        let response = egui::Modal::new(egui::Id::new("sequence-dialog")).show(ctx, |ui| {
            ui.set_width(320.0);
            match &mut dialog {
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
        self.show_dialog(ctx);
        self.player_window(ctx);
        self.track_window(ctx);
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        self.drop_target = None;
        self.wake_guard = None;
        self.save_window();
    }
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
