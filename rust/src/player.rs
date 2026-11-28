use std::collections::HashSet;
use std::path::PathBuf;
use std::time::{Duration, Instant};

use eframe::egui::{self, Align2, Color32, FontId, Rect, RichText, vec2};

use crate::gallery::fit;
use crate::media::{ImageCache, ImageState};
use crate::state::Settings;

pub(crate) struct Player {
    paths: Vec<PathBuf>,
    index: usize,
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

    pub(crate) fn preview(paths: Vec<PathBuf>, index: usize) -> Self {
        Self::new(paths, index, true, Settings::default())
    }

    fn new(paths: Vec<PathBuf>, index: usize, preview: bool, settings: Settings) -> Self {
        let duration = Duration::from_secs_f64(settings.duration_seconds);
        Self {
            paths,
            index,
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
        } else {
            "Stillframe — Slideshow"
        }
    }

    fn name(&self) -> String {
        self.paths[self.index]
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
        match cache.full(ctx, &self.paths[self.index]) {
            ImageState::Ready(texture) => {
                self.last_texture = Some(texture);
                if self.loading {
                    self.loading = false;
                    self.failed.remove(&self.index);
                    self.schedule(now);
                    let next = self.index + 1;
                    if !self.preview {
                        if let Some(path) = self.paths.get(next) {
                            cache.preload_full(ctx, path);
                        } else if self.repeat {
                            cache.preload_full(ctx, &self.paths[0]);
                        }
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
                    self.failed.insert(self.index);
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
                    format!("Could not open {}.\n{error}", self.name())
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
                        ui.horizontal(|ui| {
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
                            ui.label(
                                RichText::new(format!("{} / {}", self.index + 1, self.paths.len()))
                                    .strong(),
                            );
                            ui.add(egui::Label::new(self.name()).truncate());
                            exit = ui.button("Exit").clicked();
                        });
                        ui.add(
                            egui::ProgressBar::new(progress.clamp(0.0, 1.0)).desired_height(3.0),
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
