"""Oeffentliche Impressum-Pruefung und ihre Verdrahtung im Deploy-Workflow."""
import importlib.util
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('impressum', ROOT / 'scripts/production/check-impressum.py')
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
GOOD = {path: '<html>' + heading for path, heading in c.PAGES}


class ImpressumCheckTests(unittest.TestCase):
    def run_check(self, pages):
        def get(url):
            path = url[len('https://x'):]
            if path not in pages:
                raise OSError('down')
            return pages[path]
        return c.main('https://x/', attempts=2, get=get, sleep=lambda _: None)

    def test_only_complete_pages_pass(self):
        self.assertEqual(self.run_check(GOOD), 0)
        warn = 'Diese Seite ist noch unvollständig.'
        for bad in ({}, {'/impressum': GOOD['/impressum']}, {**GOOD, '/datenschutz': GOOD['/datenschutz'] + warn},
                    {**GOOD, '/impressum': 'Parkseite'}):
            self.assertEqual(self.run_check(bad), 1)

    def test_private_mode_passes_only_when_everything_but_the_login_is_closed(self):
        good = {path: (status, target, 'noindex') for path, (status, target) in c.PRIVATE.items()}

        def run(pages):
            return c.private_main('https://x/', attempts=2, get=lambda url: pages[url[len('https://x'):]], sleep=lambda _: None)
        self.assertEqual(run(good), 0)
        for change in ({'/': (200, '', 'noindex')}, {'/api/library': (200, '', 'noindex')}, {'/impressum': (200, '', 'noindex')},
                       {'/login': (200, '', '')}, {'/': (302, 'https://woanders', 'noindex')}, {'/login': (503, '', 'noindex')}):
            self.assertEqual(run({**good, **change}), 1, change)

    def test_markers_match_the_server_source(self):
        source = (ROOT / 'server/legalPages.ts').read_text(encoding='utf-8')
        self.assertIn('Diese Seite ist noch unvollständig.', source)
        for _, heading in c.PAGES:
            self.assertIn(heading, source)

    def test_workflow_checks_every_path_that_publishes_the_app(self):
        flow = (ROOT / '.github/workflows/production-deploy.yml').read_text(encoding='utf-8')
        self.assertEqual(flow.count('python3 scripts/production/check-impressum.py'), 2)
        self.assertIn("inputs.mode == 'fleet-up' || inputs.mode == 'app-update'", flow)
        self.assertIn("if: inputs.mode == 'legal-check'", flow)
        self.assertIn("inputs.mode != 'legal-check'", flow)


if __name__ == '__main__':
    unittest.main()
