"""Public documentation must work without the maintainer's local files."""
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from tests.check_document_pack import ENTRY_POINTS, check_links, maintained_markdown, published_paths


class PublicDocumentationTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        self.readme = self.root / 'README.md'
        self.local = self.root / 'docs' / 'private.md'
        self.local.parent.mkdir()
        self.local.touch()
        self.tracked = set(ENTRY_POINTS)

    def test_excludes_local_notes_but_rejects_links_to_them(self):
        self.assertNotIn(self.local, maintained_markdown(self.root, self.tracked))
        with self.assertRaisesRegex(AssertionError, '文件未跟踪'):
            check_links(self.root, self.readme, '[旧稿](docs/private.md#draft)', self.tracked)

    def test_screenshot_needs_both_git_entry_and_file(self):
        image = self.local.with_name('desktop shot.png')
        ref = '![桌面](docs/desktop%20shot.png)'
        image.touch()
        with self.assertRaisesRegex(AssertionError, '文件未跟踪'):
            check_links(self.root, self.readme, ref, self.tracked)
        self.tracked.add('docs/desktop shot.png')
        check_links(self.root, self.readme, ref, self.tracked)
        image.unlink()
        with self.assertRaisesRegex(AssertionError, '缺失相对链接'):
            check_links(self.root, self.readme, ref, self.tracked)

    def test_source_archive_works_without_git_and_rejects_path_escape(self):
        paths = published_paths(self.root)
        self.assertIsNone(paths)
        check_links(self.root, self.readme, '[指南](docs/private.md#example)', paths)
        with self.assertRaisesRegex(AssertionError, '越界链接'):
            check_links(self.root, self.readme, '[站外](%2E%2E/file.md)', paths)
