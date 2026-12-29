use super::*;

fn setup() -> (tempfile::TempDir, Workspace, PathBuf, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let root = compatible_path(&fs::canonicalize(temp.path()).unwrap());
    let old = root.join("originals");
    let new = root.join("moved");
    fs::create_dir(&old).unwrap();
    fs::create_dir(&new).unwrap();
    (temp, Workspace::load(root).unwrap(), old, new)
}

fn photo(folder: &Path, name: &str) -> PathBuf {
    let path = folder.join(name);
    fs::write(&path, b"original contents").unwrap();
    path
}

#[test]
fn relinking_a_shared_folder_preserves_each_sequence_order() {
    let (_temp, mut workspace, old, new) = setup();
    let a = photo(&old, "a.png");
    let b = photo(&old, "b.png");
    workspace.import(&[a.clone(), b.clone()], None).unwrap();
    workspace.save_as("First").unwrap();
    workspace.save_as("Reverse").unwrap();
    workspace.move_image(&image_id(&a), None).unwrap();
    let active = workspace.active_sequence_id.clone();
    let moved_a = new.join("a.png");
    let moved_b = new.join("b.png");
    fs::rename(a, &moved_a).unwrap();
    fs::rename(b, &moved_b).unwrap();

    let mut workspace = Workspace::load(workspace.dir.clone()).unwrap();
    let folders = workspace.scan_images().unwrap().folders;
    assert_eq!(folders.len(), 1);
    assert_eq!(folders[0].path, old);
    assert_eq!(folders[0].count, 2);
    let report = workspace.relink_folder(&old, &new).unwrap();
    assert_eq!(
        (report.images, report.sequences, report.remaining),
        (2, 2, 0)
    );
    assert_eq!(
        workspace.selected_paths(),
        [moved_b.clone(), moved_a.clone()]
    );

    let restored = Workspace::load(workspace.dir.clone()).unwrap();
    assert_eq!(restored.active_sequence_id, active);
    assert_eq!(restored.sequences[0].file_paths, [moved_a, moved_b]);
    assert_eq!(restored.sequences[1].file_paths, workspace.selected_paths());
    assert_eq!(restored.selected_paths(), workspace.selected_paths());
    assert!(restored.scan_images().unwrap().folders.is_empty());
}

#[test]
fn partial_relink_only_changes_missing_paths_from_the_chosen_folder() {
    let (_temp, mut workspace, old, new) = setup();
    let a = photo(&old, "a.png");
    let b = photo(&old, "b.png");
    let keep = photo(&old, "keep.png");
    let other = photo(&workspace.dir, "a.png");
    workspace
        .import(&[a.clone(), b.clone(), keep.clone(), other.clone()], None)
        .unwrap();
    workspace.save_as("Mixed").unwrap();
    fs::remove_file(a).unwrap();
    fs::remove_file(&b).unwrap();
    fs::remove_file(&other).unwrap();
    let moved_a = photo(&new, "a.png");
    photo(&new, "keep.png");
    photo(&new, "extra.png");

    let report = workspace.relink_folder(&old, &new).unwrap();
    assert_eq!(
        (report.images, report.sequences, report.remaining),
        (1, 1, 1)
    );
    let mut restored = Workspace::load(workspace.dir.clone()).unwrap();
    assert_eq!(
        restored.sequences[0].file_paths,
        [moved_a.clone(), b, keep.clone(), other.clone()]
    );
    let moved_b = photo(&new, "b.png");
    let report = restored.relink_folder(&old, &new).unwrap();
    assert_eq!((report.images, report.remaining), (1, 0));
    assert_eq!(
        restored.sequences[0].file_paths,
        [moved_a, moved_b, keep, other]
    );
}

#[test]
fn an_existing_target_in_the_sequence_cannot_create_a_duplicate() {
    let (_temp, mut workspace, old, new) = setup();
    let a = photo(&old, "a.png");
    let target = photo(&new, "a.png");
    workspace.import(&[a.clone(), target], None).unwrap();
    workspace.save_as("Both").unwrap();
    fs::remove_file(a).unwrap();
    let before = workspace.sequences.clone();
    let report = workspace.relink_folder(&old, &new).unwrap();
    assert_eq!(
        (report.images, report.sequences, report.remaining),
        (0, 0, 1)
    );
    let restored = Workspace::load(workspace.dir.clone()).unwrap();
    assert_eq!(restored.sequences, before);
}

#[test]
fn relinking_rolls_back_if_the_session_cannot_be_saved() {
    let (_temp, mut workspace, old, new) = setup();
    let a = photo(&old, "a.png");
    workspace.import(std::slice::from_ref(&a), None).unwrap();
    workspace.save_as("First").unwrap();
    fs::rename(&a, new.join("a.png")).unwrap();
    let catalog = workspace.dir.join(CATALOG_FILE);
    let before = fs::read(&catalog).unwrap();
    let session = workspace.dir.join(SESSION_FILE);
    fs::remove_file(&session).unwrap();
    fs::create_dir(session).unwrap();

    assert!(workspace.relink_folder(&old, &new).is_err());
    assert_eq!(workspace.sequences[0].file_paths, [a]);
    assert_eq!(fs::read(catalog).unwrap(), before);
}

#[test]
fn unnamed_slideshow_keeps_missing_slots_and_exclusions_across_edits() {
    let (_temp, mut workspace, old, new) = setup();
    let a = photo(&old, "a.png");
    let b = photo(&old, "b.png");
    let c = photo(&old, "c.png");
    let excluded = photo(&old, "excluded.png");
    workspace
        .import(&[c.clone(), b.clone(), excluded.clone(), a.clone()], None)
        .unwrap();
    workspace.remove_image(&image_id(&excluded)).unwrap();
    let moved = new.join("b.png");
    fs::rename(b, &moved).unwrap();
    let mut workspace = Workspace::load(workspace.dir.clone()).unwrap();
    assert_eq!(workspace.missing_count(), 1);
    assert_eq!(workspace.ordered_images().count(), 2);
    workspace
        .set_settings(Settings {
            repeat: false,
            ..workspace.settings
        })
        .unwrap();

    let mut workspace = Workspace::load(workspace.dir.clone()).unwrap();
    let report = workspace.relink_folder(&old, &new).unwrap();
    assert_eq!((report.images, report.sequences), (1, 0));
    let mut restored = Workspace::load(workspace.dir.clone()).unwrap();
    assert_eq!(
        restored.selected_paths(),
        [c.clone(), moved.clone(), a.clone()]
    );
    assert!(!restored.settings.repeat);
    assert!(restored.active_sequence_id.is_none());
    restored.reset_order().unwrap();
    assert_eq!(restored.selected_paths(), [a, moved, c, excluded]);
}

#[test]
fn earlier_sessions_can_recover_paths_only_kept_in_the_active_sequence() {
    let (_temp, mut workspace, old, new) = setup();
    let a = photo(&old, "a.png");
    let b = photo(&old, "b.png");
    workspace.import(&[a.clone(), b.clone()], None).unwrap();
    workspace.save_as("First").unwrap();
    let moved = new.join("a.png");
    fs::rename(a, &moved).unwrap();
    write_json(
        &workspace.dir.join(SESSION_FILE),
        &json!({
            "version": 2,
            "filePaths": [b],
            "orderedIds": [image_id(&b)],
            "activeSequenceId": workspace.active_sequence_id,
        }),
    )
    .unwrap();

    let mut restored = Workspace::load(workspace.dir.clone()).unwrap();
    assert_eq!(restored.missing_count(), 1);
    restored.relink_folder(&old, &new).unwrap();
    assert_eq!(restored.selected_paths(), [moved, b]);
    assert_eq!(restored.ordered_images().count(), 2);
}

#[test]
fn checking_again_recovers_files_restored_in_place() {
    let (_temp, mut workspace, old, new) = setup();
    let a = photo(&old, "a.png");
    workspace.import(std::slice::from_ref(&a), None).unwrap();
    let moved = new.join("a.png");
    fs::rename(&a, &moved).unwrap();
    let scan = workspace.scan_images().unwrap();
    workspace.apply_scan(&scan);
    assert_eq!(workspace.ordered_images().count(), 0);
    fs::rename(moved, a).unwrap();
    let scan = workspace.scan_images().unwrap();
    workspace.apply_scan(&scan);
    assert!(scan.folders.is_empty());
    assert_eq!(workspace.ordered_images().count(), 1);
}
