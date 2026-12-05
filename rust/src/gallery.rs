use std::{path::PathBuf, time::Duration};

use eframe::egui::{
    self, Align2, Color32, FontId, Pos2, Rect, Sense, Stroke, StrokeKind, Vec2, pos2, vec2,
};

use crate::media::{ImageCache, ImageState};
use crate::state::Image;
use crate::{BORDER, INK, MUTED, TEAL};

const GAP: f32 = 12.0;
const LABEL_HEIGHT: f32 = 37.0;
const REMOVE_WIDTH: f32 = 68.0;
const UV: Rect = Rect {
    min: Pos2::ZERO,
    max: pos2(1.0, 1.0),
};

#[derive(Default)]
pub(crate) struct Gallery {
    dragged: Option<String>,
    scroll_override: Option<f32>,
}

pub(crate) enum GalleryAction {
    Browse,
    Preview(usize),
    ShowInExplorer(PathBuf),
    Remove(String),
    Move { id: String, before: Option<String> },
}

#[derive(Default)]
pub(crate) struct GalleryResponse {
    pub(crate) action: Option<GalleryAction>,
    pub(crate) drop_before: Option<String>,
}

impl Gallery {
    pub(crate) fn reset_scroll(&mut self) {
        self.dragged = None;
        self.scroll_override = Some(0.0);
    }

    pub(crate) fn show(
        &mut self,
        ui: &mut egui::Ui,
        images: &[Image],
        cache: &mut ImageCache,
        thumbnail_width: u32,
        external_hover: Option<Pos2>,
        external_drop: Option<Pos2>,
    ) -> GalleryResponse {
        if images.is_empty() {
            self.reset_scroll();
            return GalleryResponse {
                action: empty_gallery(ui, external_hover),
                drop_before: None,
            };
        }

        let width = (thumbnail_width as f32).min((ui.available_width() - 14.0).max(1.0));
        let height = width * 0.75 + LABEL_HEIGHT;
        let columns = (((ui.available_width() - 14.0 + GAP) / (width + GAP)) as usize).max(1);
        let rows = images.len().div_ceil(columns);
        let mut action = None;
        let pointer = ui.ctx().pointer_interact_pos();
        let released =
            ui.input(|input| input.pointer.button_released(egui::PointerButton::Primary));
        let pointer_down = ui.input(|input| input.pointer.primary_down());
        let mut scroll = egui::ScrollArea::vertical()
            .id_salt("image-gallery")
            .auto_shrink([false, false])
            .scroll_source(
                egui::scroll_area::ScrollSource::SCROLL_BAR
                    | egui::scroll_area::ScrollSource::MOUSE_WHEEL,
            );
        if let Some(offset) = self.scroll_override.take() {
            scroll = scroll.vertical_scroll_offset(offset);
        }
        let output = scroll.show_viewport(ui, |ui, visible| {
            let row_step = height + GAP;
            let first_row = ((visible.min.y / row_step) as usize).saturating_sub(1);
            let last_row = (((visible.max.y / row_step) as usize).saturating_add(2)).min(rows);
            let size = vec2(
                ui.available_width(),
                (rows as f32 * row_step - GAP).max(visible.height()),
            );
            let (content, _) = ui.allocate_exact_size(size, Sense::hover());
            let grid = Grid {
                origin: content.min,
                width,
                height,
                columns,
                count: images.len(),
            };
            let clip = ui.clip_rect();
            for row in first_row..last_row {
                for column in 0..columns {
                    let index = row * columns + column;
                    let Some(image) = images.get(index) else {
                        break;
                    };
                    let rect = grid.card(index);
                    if !rect.intersects(clip) {
                        continue;
                    }
                    let image_area = Rect::from_min_max(
                        rect.min,
                        pos2(rect.right(), rect.bottom() - LABEL_HEIGHT),
                    );
                    let card =
                        ui.interact(image_area, ui.id().with(&image.id), Sense::click_and_drag());
                    card.widget_info(|| {
                        egui::WidgetInfo::labeled(
                            egui::WidgetType::Button,
                            ui.is_enabled(),
                            format!("Preview {}", image.name),
                        )
                    });
                    if card.drag_started_by(egui::PointerButton::Primary) {
                        self.dragged = Some(image.id.clone());
                    }
                    if card.double_clicked()
                        || (card.clicked() && !card.clicked_by(egui::PointerButton::Primary))
                    {
                        action = Some(GalleryAction::Preview(index));
                    }
                    card.context_menu(|ui| {
                        if ui.button("Show in File Explorer").clicked() {
                            action = Some(GalleryAction::ShowInExplorer(image.path.clone()));
                            ui.close();
                        }
                    });
                    let dragging = self.dragged.as_deref() == Some(image.id.as_str());
                    draw_card(
                        ui,
                        cache,
                        image,
                        rect,
                        thumbnail_width,
                        card.hovered(),
                        dragging,
                    );
                    if card.hovered() || dragging {
                        ui.ctx().set_cursor_icon(if dragging {
                            egui::CursorIcon::Grabbing
                        } else {
                            egui::CursorIcon::Grab
                        });
                    }
                    let remove = Rect::from_min_size(
                        pos2(rect.right() - REMOVE_WIDTH - 6.0, rect.bottom() - 32.0),
                        vec2(REMOVE_WIDTH, 27.0),
                    );
                    let remove = ui
                        .new_child(
                            egui::UiBuilder::new()
                                .id(ui.id().with(("remove", &image.id)))
                                .max_rect(remove)
                                .layout(egui::Layout::centered_and_justified(
                                    egui::Direction::TopDown,
                                )),
                        )
                        .add(egui::Button::new("Remove"));
                    let description = format!("Remove {} from this sequence", image.name);
                    remove.widget_info(|| {
                        egui::WidgetInfo::labeled(
                            egui::WidgetType::Button,
                            remove.enabled(),
                            &description,
                        )
                    });
                    if remove.on_hover_text(description).clicked() {
                        action = Some(GalleryAction::Remove(image.id.clone()));
                    }
                }
            }
            (grid, clip)
        });

        let (grid, clip) = output.inner;
        let internal_hover = self.dragged.as_ref().and(pointer);
        let hover = external_hover
            .or(internal_hover)
            .filter(|pos| clip.contains(*pos));
        if let Some(hover) = hover {
            let (index, x, top, bottom) = grid.insertion(hover);
            let top = top.max(clip.top());
            let bottom = bottom.min(clip.bottom());
            if bottom > top {
                ui.painter()
                    .line_segment([pos2(x, top), pos2(x, bottom)], Stroke::new(3.0_f32, TEAL));
                ui.painter().circle_filled(pos2(x, top), 3.0, TEAL);
                ui.painter().circle_filled(pos2(x, bottom), 3.0, TEAL);
            }
            let edge = 36.0_f32.min(clip.height() * 0.25);
            let motion = if hover.y < clip.top() + edge {
                (hover.y - (clip.top() + edge)) * 0.45
            } else if hover.y > clip.bottom() - edge {
                (hover.y - (clip.bottom() - edge)) * 0.45
            } else {
                0.0
            };
            if motion.abs() > 0.5 {
                let limit = (output.content_size.y - clip.height()).max(0.0);
                let offset = (output.state.offset.y + motion).clamp(0.0, limit);
                if (offset - output.state.offset.y).abs() > 0.5 {
                    self.scroll_override = Some(offset);
                    ui.ctx().request_repaint_after(Duration::from_millis(16));
                }
            }
            if released && let Some(id) = self.dragged.take() {
                action = Some(GalleryAction::Move {
                    id,
                    before: images.get(index).map(|image| image.id.clone()),
                });
            }
        }
        if !pointer_down {
            self.dragged = None;
        }
        let drop_before = external_drop
            .filter(|position| clip.contains(*position))
            .and_then(|position| images.get(grid.insertion(position).0))
            .map(|image| image.id.clone());
        GalleryResponse {
            action,
            drop_before,
        }
    }
}

fn empty_gallery(ui: &mut egui::Ui, hover: Option<Pos2>) -> Option<GalleryAction> {
    let (rect, _) = ui.allocate_exact_size(ui.available_size(), Sense::hover());
    let hovered = hover.is_some_and(|point| rect.contains(point));
    ui.painter().rect_filled(
        rect,
        10,
        if hovered {
            Color32::from_rgb(227, 243, 230)
        } else {
            Color32::WHITE
        },
    );
    ui.painter().rect_stroke(
        rect,
        10,
        Stroke::new(1.0_f32, if hovered { TEAL } else { BORDER }),
        StrokeKind::Inside,
    );
    ui.painter().text(
        rect.center() - vec2(0.0, 48.0),
        Align2::CENTER_CENTER,
        "Drop images here",
        FontId::proportional(23.0),
        INK,
    );
    ui.painter().text(
        rect.center() - vec2(0.0, 19.0),
        Align2::CENTER_CENTER,
        "Drag image files from Windows Explorer",
        FontId::proportional(13.0),
        MUTED,
    );
    let button = Rect::from_center_size(rect.center() + vec2(0.0, 25.0), vec2(126.0, 34.0));
    ui.put(button, crate::primary_button("Browse images"))
        .clicked()
        .then_some(GalleryAction::Browse)
}

fn draw_card(
    ui: &egui::Ui,
    cache: &mut ImageCache,
    image: &Image,
    rect: Rect,
    width: u32,
    hovered: bool,
    dragging: bool,
) {
    let painter = ui.painter();
    painter.rect_filled(rect, 8, Color32::WHITE);
    let preview = Rect::from_min_max(
        rect.min + vec2(3.0, 3.0),
        pos2(rect.right() - 3.0, rect.bottom() - LABEL_HEIGHT),
    );
    painter.rect_filled(preview, 5, Color32::from_rgb(235, 241, 234));
    match cache.thumbnail(ui.ctx(), &image.path, width) {
        ImageState::Ready(texture) => {
            let tint = if dragging {
                Color32::from_white_alpha(105)
            } else {
                Color32::WHITE
            };
            let image_rect =
                Rect::from_center_size(preview.center(), fit(texture.size_vec2(), preview.size()));
            painter.image(texture.id(), image_rect, UV, tint);
        }
        ImageState::Loading => {
            painter.text(
                preview.center(),
                Align2::CENTER_CENTER,
                "Loading…",
                FontId::proportional(13.0),
                MUTED,
            );
        }
        ImageState::Failed(_) => {
            painter.text(
                preview.center(),
                Align2::CENTER_CENTER,
                "Image unavailable",
                FontId::proportional(13.0),
                MUTED,
            );
        }
    }
    let label = Rect::from_min_max(
        pos2(rect.left() + 10.0, preview.bottom()),
        pos2(rect.right() - REMOVE_WIDTH - 14.0, rect.bottom()),
    );
    painter
        .with_clip_rect(label.intersect(ui.clip_rect()))
        .text(
            pos2(label.left(), label.center().y),
            Align2::LEFT_CENTER,
            &image.name,
            FontId::proportional(13.0),
            INK,
        );
    painter.rect_stroke(
        rect,
        8,
        Stroke::new(1.0_f32, if hovered { TEAL } else { BORDER }),
        StrokeKind::Inside,
    );
}

pub(crate) fn fit(image: Vec2, available: Vec2) -> Vec2 {
    image * (available.x / image.x).min(available.y / image.y)
}

struct Grid {
    origin: Pos2,
    width: f32,
    height: f32,
    columns: usize,
    count: usize,
}

impl Grid {
    fn card(&self, index: usize) -> Rect {
        let row = index / self.columns;
        let col = index % self.columns;
        Rect::from_min_size(
            self.origin
                + vec2(
                    col as f32 * (self.width + GAP),
                    row as f32 * (self.height + GAP),
                ),
            vec2(self.width, self.height),
        )
    }

    fn insertion(&self, point: Pos2) -> (usize, f32, f32, f32) {
        let first_card = self.card(0);
        let last_card = self.card(self.count - 1);
        if point.y < first_card.top() {
            return Self::marker(0, first_card, true);
        }
        if point.y > last_card.bottom() {
            return Self::marker(self.count, last_card, false);
        }
        let row = ((point.y - self.origin.y + GAP / 2.0) / (self.height + GAP)) as usize;
        let first = row.saturating_mul(self.columns).min(self.count);
        let end = (first + self.columns).min(self.count);
        for index in first..end {
            let card = self.card(index);
            if point.x < card.center().x {
                return Self::marker(index, card, true);
            }
        }
        Self::marker(end, self.card(end - 1), false)
    }

    fn marker(index: usize, card: Rect, before: bool) -> (usize, f32, f32, f32) {
        let x = if before {
            card.left() - GAP / 2.0
        } else {
            card.right() + GAP / 2.0
        };
        (index, x, card.top() + 2.0, card.bottom() - 2.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insertion_respects_card_halves_and_wrapped_rows() {
        let grid = Grid {
            origin: pos2(10.0, 20.0),
            width: 100.0,
            height: 90.0,
            columns: 2,
            count: 5,
        };
        assert_eq!(grid.insertion(pos2(12.0, 45.0)).0, 0);
        assert_eq!(grid.insertion(pos2(95.0, 45.0)).0, 1);
        assert_eq!(grid.insertion(pos2(260.0, 45.0)).0, 2);
        assert_eq!(grid.insertion(pos2(12.0, 145.0)).0, 2);
        assert_eq!(grid.insertion(pos2(12.0, 117.0)).0, 2);
        assert_eq!(grid.insertion(pos2(250.0, 300.0)).0, 5);
        assert_eq!(grid.insertion(pos2(12.0, 318.0)).0, 5);
        assert_eq!(grid.insertion(pos2(12.0, 500.0)).0, 5);
    }
}
