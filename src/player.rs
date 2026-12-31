use std::collections::HashSet;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use eframe::egui::{self, Align2, Color32, FontId, Rect, vec2};

use crate::gallery::fit;
use crate::media::{ImageCache, ImageState};
use crate::state::Settings;

// Shuffle indices so failed loads stay associated with the same file across passes.
struct Shuffle {
    order: Vec<usize>,
    previous: Option<Vec<usize>>,
    next: Vec<usize>,
}

impl Shuffle {
    fn new(count: usize) -> Self {
        let mut order: Vec<_> = (0..count).collect();
        fastrand::shuffle(&mut order);
        Self {
            order,
            previous: None,
            next: Vec::new(),
        }
    }

    // Preloading and advancing must agree on the first image of the next pass.
    fn next_order(&mut self) -> &mut Vec<usize> {
        if self.next.is_empty() {
            self.next.clone_from(&self.order);
            fastrand::shuffle(&mut self.next);
            if self.next.len() > 1 && self.next.first() == self.order.last() {
                let other = fastrand::usize(1..self.next.len());
                self.next.swap(0, other);
            }
        }
        &mut self.next
    }

    fn change_pass(&mut self, forward: bool) {
        if forward {
            let next = std::mem::take(self.next_order());
            self.previous = Some(std::mem::replace(&mut self.order, next));
        } else {
            // Keep one pass of history for Previous, then Next, across a boundary.
            let previous = self.previous.take().unwrap_or_else(|| self.order.clone());
            self.next = std::mem::replace(&mut self.order, previous);
        }
    }
}

pub(crate) struct Player {
    paths: Vec<PathBuf>,
    index: usize,
    shuffle: Option<Shuffle>,
    preview: bool,
    repeat: bool,
    duration: Duration,
    remaining: Duration,
    deadline: Option<Instant>,
    paused_until: Option<Instant>,
    playing: bool,
    ended: bool,
    loading: bool,
    failed: HashSet<usize>,
    last_texture: Option<egui::TextureHandle>,
    first_frame: bool,
    controls_visible: bool,
    controls_rect: Option<Rect>,
}

impl Player {
    pub(crate) fn slideshow(paths: Vec<PathBuf>, settings: Settings) -> Self {
        Self::new(paths, 0, false, settings)
    }

    pub(crate) fn shuffled(paths: Vec<PathBuf>, settings: Settings) -> Self {
        let mut player = Self::slideshow(paths, settings);
        player.shuffle = Some(Shuffle::new(player.paths.len()));
        player
    }

    pub(crate) fn preview(paths: Vec<PathBuf>, index: usize) -> Self {
        Self::new(paths, index, true, Settings::default())
    }

    fn new(paths: Vec<PathBuf>, index: usize, preview: bool, settings: Settings) -> Self {
        let duration = Duration::from_secs_f64(settings.duration_seconds);
        Self {
            paths,
            index,
            shuffle: None,
            preview,
            repeat: settings.repeat,
            duration,
            remaining: duration,
            deadline: None,
            paused_until: None,
            playing: !preview,
            ended: false,
            loading: true,
            failed: HashSet::new(),
            last_texture: None,
            first_frame: true,
            controls_visible: false,
            controls_rect: None,
        }
    }

    pub(crate) fn title(&self) -> &'static str {
        if self.preview {
            "Stillframe — Image preview"
        } else if self.shuffle.is_some() {
            "Stillframe — Shuffle all sequences"
        } else {
            "Stillframe — Slideshow"
        }
    }

    fn image_at(&self, position: usize) -> usize {
        self.shuffle
            .as_ref()
            .map_or(position, |s| s.order[position])
    }

    fn next_image(&mut self) -> Option<usize> {
        if self.preview {
            None
        } else if self.index + 1 < self.paths.len() {
            Some(self.image_at(self.index + 1))
        } else if self.repeat {
            Some(self.shuffle.as_mut().map_or(0, |s| s.next_order()[0]))
        } else {
            None
        }
    }

    fn name(&self) -> String {
        self.paths[self.image_at(self.index)]
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned()
    }

    fn show_index(&mut self, index: usize, cache: &mut ImageCache) {
        if index == self.index {
            cache.reset_full_playback();
        }
        self.index = index;
        self.remaining = self.duration;
        self.deadline = None;
        self.loading = true;
        self.ended = false;
    }

    fn advance(&mut self, direction: isize, cache: &mut ImageCache) {
        let target = self.index as isize + direction;
        let count = self.paths.len() as isize;
        if (0..count).contains(&target) {
            self.show_index(target as usize, cache);
        } else if !self.preview && self.repeat {
            if let Some(shuffle) = &mut self.shuffle {
                shuffle.change_pass(direction > 0);
            }
            self.show_index(target.rem_euclid(count) as usize, cache);
        } else if !self.preview && target >= count {
            self.playing = false;
            self.ended = true;
            self.deadline = None;
            self.paused_until = None;
            self.remaining = Duration::ZERO;
        }
    }

    fn schedule(&mut self, now: Instant) {
        if self.playing && !self.loading && !self.ended {
            self.deadline = Some(now + self.remaining);
        }
    }

    fn toggle(&mut self, now: Instant, cache: &mut ImageCache) {
        if self.preview {
            return;
        }
        if self.ended {
            self.playing = true;
            if let Some(shuffle) = &mut self.shuffle {
                shuffle.change_pass(true);
            }
            self.show_index(0, cache);
        } else if self.playing {
            if let Some(deadline) = self.deadline.take() {
                self.remaining = deadline.saturating_duration_since(now);
            }
            self.playing = false;
            self.paused_until = Some(now + Duration::from_millis(1500));
        } else {
            self.playing = true;
            self.paused_until = None;
            self.schedule(now);
        }
    }

    pub(crate) fn show(&mut self, ctx: &egui::Context, cache: &mut ImageCache) -> bool {
        if self.first_frame {
            ctx.send_viewport_cmd(egui::ViewportCommand::Fullscreen(true));
            ctx.send_viewport_cmd(egui::ViewportCommand::Focus);
        }
        let (close, left, right, toggle, cursor, moved, focused) = ctx.input(|input| {
            let keyboard =
                !input.modifiers.alt && !input.modifiers.ctrl && !input.modifiers.command;
            (
                input.viewport().close_requested()
                    || (keyboard && input.key_pressed(egui::Key::Escape)),
                keyboard && input.key_pressed(egui::Key::ArrowLeft),
                keyboard && input.key_pressed(egui::Key::ArrowRight),
                keyboard && input.key_pressed(egui::Key::Space),
                input.pointer.hover_pos(),
                input.pointer.delta() != egui::Vec2::ZERO,
                input.focused,
            )
        });
        if close {
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            return true;
        }
        if self.paths.is_empty() {
            return false;
        }

        let now = Instant::now();
        if toggle {
            self.toggle(now, cache);
        }
        if left {
            self.advance(-1, cache);
        } else if right || self.deadline.is_some_and(|deadline| now >= deadline) {
            self.advance(1, cache);
        }

        let mut message = None;
        let image = self.image_at(self.index);
        match cache.full(ctx, &self.paths[image]) {
            ImageState::Ready(texture) => {
                self.last_texture = Some(texture);
                if self.loading {
                    self.loading = false;
                    self.failed.remove(&image);
                    self.schedule(now);
                    if let Some(next) = self.next_image() {
                        cache.preload_full(ctx, &self.paths[next]);
                    }
                }
            }
            ImageState::Loading => {
                if self.last_texture.is_none() {
                    message = Some("Loading image…".into());
                }
            }
            ImageState::Failed(error) => {
                if self.loading {
                    self.loading = false;
                    self.last_texture = None;
                    self.failed.insert(image);
                    self.remaining = self.duration.min(Duration::from_millis(1500));
                    if self.failed.len() == self.paths.len() {
                        self.playing = false;
                        self.paused_until = None;
                    } else {
                        self.schedule(now);
                    }
                }
                message = Some(if self.preview {
                    format!(
                        "Could not open {}.\n{error}\nUse Left/Right to navigate or Escape to return.",
                        self.name()
                    )
                } else if self.failed.len() == self.paths.len() {
                    "None of these images could be opened.\nPress Escape to return.".into()
                } else {
                    "Could not open this image.".into()
                });
            }
        }
        if self.ended {
            message =
                Some("Slideshow complete.\nPress Space to replay or Escape to return.".into());
        }

        let content = ctx.content_rect();
        if !focused || cursor.is_none() {
            self.controls_visible = false;
        } else if !self.first_frame && moved {
            self.controls_visible = !self.preview
                && cursor.is_some_and(|point| {
                    point.y <= content.top() + 64.0
                        || self
                            .controls_rect
                            .is_some_and(|rect| self.controls_visible && rect.contains(point))
                });
        }
        self.first_frame = false;
        if focused && !self.controls_visible {
            ctx.set_cursor_icon(egui::CursorIcon::None);
        }

        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(Color32::BLACK))
            .show(ctx, |ui| {
                let stage = ui.max_rect();
                if let Some(texture) = &self.last_texture {
                    let image = Rect::from_center_size(
                        stage.center(),
                        fit(texture.size_vec2(), stage.size()),
                    );
                    ui.painter().image(
                        texture.id(),
                        image,
                        Rect::from_min_max(egui::Pos2::ZERO, egui::pos2(1.0, 1.0)),
                        Color32::WHITE,
                    );
                }
                if let Some(message) = message {
                    let anchor = if self.ended {
                        Align2::CENTER_BOTTOM
                    } else {
                        Align2::CENTER_CENTER
                    };
                    let at = if self.ended {
                        stage.center_bottom() - vec2(0.0, 42.0)
                    } else {
                        stage.center()
                    };
                    overlay(ui.painter(), at, anchor, &message, 18.0);
                } else if let Some(until) = self.paused_until
                    && until > now
                {
                    overlay(
                        ui.painter(),
                        stage.center(),
                        Align2::CENTER_CENTER,
                        "Paused",
                        24.0,
                    );
                    ctx.request_repaint_after(until - now);
                }
            });

        if let Some(deadline) = self.deadline {
            ctx.request_repaint_after(deadline.saturating_duration_since(now));
        }
        if self.controls_visible && self.controls(ctx, cache, now) {
            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
            return true;
        }
        false
    }

    fn controls(&mut self, ctx: &egui::Context, cache: &mut ImageCache, now: Instant) -> bool {
        let left = self.deadline.map_or(self.remaining, |deadline| {
            deadline.saturating_duration_since(now)
        });
        let progress = (1.0 - left.as_secs_f64() / self.duration.as_secs_f64()) as f32;
        let toggle_label = if self.ended {
            "Replay"
        } else if self.playing {
            "Pause"
        } else {
            "Resume"
        };
        let mut exit = false;
        let area = egui::Area::new(egui::Id::new("player-controls"))
            .order(egui::Order::Foreground)
            .anchor(Align2::CENTER_TOP, vec2(0.0, 16.0))
            .show(ctx, |ui| {
                ui.visuals_mut().override_text_color = Some(Color32::WHITE);
                ui.visuals_mut().widgets.inactive.weak_bg_fill = Color32::from_gray(52);
                ui.visuals_mut().widgets.hovered.weak_bg_fill = Color32::from_gray(80);
                ui.visuals_mut().widgets.active.weak_bg_fill = Color32::from_gray(100);
                egui::Frame::new()
                    .fill(Color32::from_rgba_unmultiplied(26, 34, 39, 242))
                    .corner_radius(8)
                    .inner_margin(10)
                    .show(ui, |ui| {
                        let buttons = ui.horizontal(|ui| {
                            if ui
                                .add_enabled(
                                    self.repeat || self.index > 0,
                                    egui::Button::new("Previous"),
                                )
                                .clicked()
                            {
                                self.advance(-1, cache);
                                ctx.request_repaint();
                            }
                            if ui.button(toggle_label).clicked() {
                                self.toggle(now, cache);
                                ctx.request_repaint();
                            }
                            if ui
                                .add_enabled(
                                    self.repeat || self.index + 1 < self.paths.len(),
                                    egui::Button::new("Next"),
                                )
                                .clicked()
                            {
                                self.advance(1, cache);
                                ctx.request_repaint();
                            }
                            exit = ui.button("Exit").clicked();
                        });
                        ui.add(
                            egui::ProgressBar::new(progress.clamp(0.0, 1.0))
                                .desired_width(buttons.response.rect.width())
                                .desired_height(3.0),
                        );
                    });
            });
        self.controls_rect = Some(area.response.rect);
        if self.playing {
            ctx.request_repaint_after(Duration::from_millis(33));
        }
        exit
    }
}

fn overlay(painter: &egui::Painter, at: egui::Pos2, anchor: Align2, text: &str, size: f32) {
    let galley = painter.layout(
        text.into(),
        FontId::proportional(size),
        Color32::WHITE,
        650.0,
    );
    let rect = anchor.anchor_size(at, galley.size());
    painter.rect_filled(
        rect.expand2(vec2(18.0, 10.0)),
        8,
        Color32::from_black_alpha(190),
    );
    painter.galley(rect.min, galley, Color32::WHITE);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slideshow_controls_and_load_errors_show_no_numbers() {
        let folder = tempfile::tempdir().unwrap();
        let photo = folder.path().join("photo123.png");
        image::RgbImage::new(1, 1).save(&photo).unwrap();
        let paths = vec![photo, folder.path().join("missing456.png")];
        for mut player in [
            Player::slideshow(paths.clone(), Settings::default()),
            Player::shuffled(paths, Settings::default()),
        ] {
            let ctx = egui::Context::default();
            let mut cache = ImageCache::default();
            let render = |player: &mut Player, cache: &mut ImageCache, y| {
                let input = egui::RawInput {
                    events: vec![egui::Event::PointerMoved(egui::pos2(100.0, y))],
                    ..Default::default()
                };
                ctx.run(input, |ctx| {
                    player.show(ctx, cache);
                })
            };
            // Move into the controls and let egui measure the toolbar before checking it.
            let _ = render(&mut player, &mut cache, 200.0);
            let _ = render(&mut player, &mut cache, 20.0);
            for index in 0..player.paths.len() {
                player.show_index(index, &mut cache);
                let deadline = Instant::now() + Duration::from_secs(5);
                let output = loop {
                    let output = render(&mut player, &mut cache, 20.0);
                    if !player.loading {
                        break output;
                    }
                    assert!(Instant::now() < deadline, "Image load timed out");
                    std::thread::yield_now();
                };
                let labels: Vec<_> = output
                    .shapes
                    .iter()
                    .filter_map(|shape| match &shape.shape {
                        egui::Shape::Text(text) => Some(text.galley.text()),
                        _ => None,
                    })
                    .collect();
                assert!(labels.contains(&"Next"), "{labels:?}");
                assert_eq!(
                    labels.contains(&"Could not open this image."),
                    player.image_at(index) == 1
                );
                assert!(
                    !labels.iter().any(|s| s.contains(char::is_numeric)),
                    "{labels:?}"
                );
            }
        }
    }

    #[test]
    fn shuffled_passes_cover_every_image_and_keep_navigation_and_preloading_in_sync() {
        let mut cache = ImageCache::default();
        let paths: Vec<_> = (0..8).map(|i| PathBuf::from(format!("{i}.png"))).collect();
        let mut player = Player::shuffled(paths.clone(), Settings::default());
        for _ in 0..4 {
            let mut seen = HashSet::new();
            for i in 0..paths.len() {
                assert_eq!(player.index, i);
                let current = player.name();
                assert!(seen.insert(current.clone()));
                let next = player.next_image().unwrap();
                player.advance(1, &mut cache);
                assert_eq!(player.name(), paths[next].to_string_lossy());
                assert_ne!(player.name(), current);
                player.advance(-1, &mut cache);
                assert_eq!(player.name(), current);
                player.advance(1, &mut cache);
                assert_eq!(player.name(), paths[next].to_string_lossy());
            }
            assert_eq!(seen.len(), paths.len());
        }
    }

    #[test]
    fn shuffled_slideshow_uses_current_timing_and_stops_until_replay() {
        let mut cache = ImageCache::default();
        let mut player = Player::shuffled(
            vec!["a.png".into(), "b.png".into(), "c.png".into()],
            Settings {
                duration_seconds: 2.5,
                repeat: false,
                ..Settings::default()
            },
        );
        assert_eq!(player.duration, Duration::from_millis(2500));
        player.advance(-1, &mut cache);
        assert_eq!(player.index, 0);
        player.advance(1, &mut cache);
        player.advance(1, &mut cache);
        assert_eq!(player.next_image(), None);
        let last = player.name();
        player.advance(1, &mut cache);
        assert!(player.ended);
        player.toggle(Instant::now(), &mut cache);
        assert!(player.playing);
        assert_eq!(player.index, 0);
        assert_ne!(player.name(), last);
    }

    #[test]
    fn one_shuffled_image_can_repeat() {
        let mut cache = ImageCache::default();
        let mut player = Player::shuffled(vec!["only.png".into()], Settings::default());
        assert_eq!(player.next_image(), Some(0));
        player.advance(1, &mut cache);
        assert_eq!(player.name(), "only.png");
        assert!(player.playing);
    }

    #[test]
    fn preview_stops_at_both_ends() {
        let mut cache = ImageCache::default();
        let mut player = Player::preview(vec!["a.png".into(), "b.png".into()], 0);
        player.advance(-1, &mut cache);
        assert_eq!(player.index, 0);
        player.advance(1, &mut cache);
        player.advance(1, &mut cache);
        assert_eq!(player.index, 1);
        assert!(!player.ended);
    }

    #[test]
    fn non_repeating_slideshow_holds_and_replays_from_start() {
        let mut cache = ImageCache::default();
        let mut player = Player::slideshow(
            vec!["a.png".into(), "b.png".into()],
            Settings {
                repeat: false,
                ..Settings::default()
            },
        );
        player.advance(1, &mut cache);
        player.advance(1, &mut cache);
        assert!(player.ended);
        assert_eq!(player.index, 1);
        player.toggle(Instant::now(), &mut cache);
        assert_eq!(player.index, 0);
        assert!(player.playing);
        assert!(!player.ended);
    }
}
