"""Ausrollen nur mit grünen Pflicht-Checks; Rückweg, Prüfung, Abbau und Sicherung nie blockieren."""
import importlib.util
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('green', ROOT / 'scripts/production/require-green-checks.py')
green = importlib.util.module_from_spec(spec)
spec.loader.exec_module(green)
WORKFLOW = (ROOT / '.github/workflows/production-deploy.yml').read_text()
CI = (ROOT / '.github/workflows/ci.yml').read_text()
GATED = {'deploy', 'full', 'app-update', 'fleet-up'}


def run(name, number, status='completed', conclusion='success', slug='github-actions'):
    return {'name': name, 'id': number, 'status': status, 'conclusion': conclusion, 'app': {'slug': slug}}


ALL = [run(name, number) for number, name in enumerate(green.REQUIRED)]


class Decision(unittest.TestCase):
    def test_all_green(self):
        self.assertEqual(green.problems(ALL + [run('fleet', 99, conclusion='failure')]), [])

    def test_missing_running_failed_cancelled_and_foreign_checks_block(self):
        self.assertEqual(len(green.problems([])), len(green.REQUIRED))
        for bad in (run('verify', 50, 'in_progress', None), run('verify', 50, conclusion='failure'),
                    run('verify', 50, conclusion='cancelled'), run('verify', 50, conclusion='skipped')):
            self.assertEqual(len(green.problems(ALL + [bad])), 1, bad)
        self.assertEqual(len(green.problems(ALL[1:] + [run('verify', 50, slug='fremd')])), 1)

    def test_newest_run_wins_after_a_retry(self):
        self.assertEqual(green.problems([run('verify', 60), run('verify', 50, conclusion='failure')] + ALL[1:]), [])


class Wiring(unittest.TestCase):
    def test_required_names_exist_in_ci(self):
        for name in green.REQUIRED:
            self.assertRegex(CI, rf'(?m)^  {re.escape(name)}:$|^    name: {re.escape(name)}$')

    def test_exactly_the_code_rollouts_are_gated_and_first(self):
        steps = re.findall(r"- name: Pflicht-Checks[^\n]*\n\s+if: ([^\n]+)\n\s+run: python3 scripts/production/require-green-checks\.py", WORKFLOW)
        self.assertEqual(len(steps), 2)
        self.assertEqual({mode for step in steps for mode in re.findall(r"inputs\.mode == '([\w-]+)'", step)}, GATED)
        self.assertNotRegex(' '.join(steps), r'!=|always|failure')
        fleet = WORKFLOW[WORKFLOW.index('\n  fleet:'):]
        self.assertLess(fleet.index('require-green-checks.py'), fleet.index('SSH-Schluessel bereitstellen'))
        production = WORKFLOW[WORKFLOW.index('\n  production:'):]
        self.assertLess(production.index('require-green-checks.py'), production.index('deploy.py --mode'))


if __name__ == '__main__':
    unittest.main()
