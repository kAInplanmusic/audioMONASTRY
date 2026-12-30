import importlib.util
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('server_proof', ROOT / 'scripts/production/server-proof.py')
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
IPS = {'app': '192.0.2.1', 'edge': '192.0.2.2'}


class Flotte:
    """Nachgestellte App und Knoten; `lost` = Upload nach Neustart weg, `reject` = Alarm-Zustellung abgewiesen."""

    def __init__(self, lost=False, reject=False, copy='a' * 64):
        self.lost, self.reject, self.copy = lost, reject, copy
        self.file, self.listed, self.restarted, self.polls, self.scripts, self.deleted = None, False, False, 0, [], []

    def run(self, ip, script):
        self.scripts.append((ip, script))
        if 'docker restart' in script:
            self.restarted = True
            if self.lost:
                self.file, self.listed = None, False
        elif 'REQUIRE_OFFSITE' in script:
            return 0, 'WEG=docker:audiomonastry:hetzner\nLOKAL=' + 'a' * 64 + '\nKOPIE=' + self.copy + '\n'
        elif 'alertmanager' in script:
            self.polls += 1
            firing = self.polls > 3
            alerts = [{'labels': {'alertname': p.ALERT}, 'state': 'firing' if firing else 'pending'}] if self.polls > 1 else []
            return 0, '\n'.join([json.dumps({'data': {'alerts': alerts}}), json.dumps({'data': {'result': []}}),
                                 'alertmanager_notifications_total{integration="webhook"} %d' % (3 if firing else 2),
                                 'alertmanager_notifications_failed_total{integration="webhook"} %d' % (2 if firing and self.reject else 1)])
        return 0, ''

    def fetch(self, url, token=None, data=None, headers=None):
        if url == p.WWW:
            return 308, b'', p.BASE + '/login'
        if url.endswith('/api/upload/sample'):
            self.file, self.listed = data.split(b'audio/wav\r\n\r\n', 1)[1].rsplit(b'\r\n--', 1)[0], True
            return 200, json.dumps({'sample': {'id': 'sample-abc-12xyz', 'url': '/api/media/r2/uploads/samples/1-x.wav'}}).encode(), ''
        if url.endswith('/api/library'):
            return 200, b'[{"id":"sample-abc-12xyz"}]' if self.listed else b'[]', ''
        if '/api/media/' in url:
            return (200, self.file, '') if self.file else (404, b'', '')
        return 200, b'{}', ''

    def forget(self, key):
        self.deleted.append(key)
        return True

    def main(self):
        out = io.StringIO()
        with redirect_stdout(out):
            code = p.main(IPS, 'geheim-token', self.run, self.fetch, self.forget, lambda _s: None)
        report = {}
        for line in out.getvalue().splitlines():
            report.update(json.loads(line))
        self.output = out.getvalue()
        return code, report


class ServerProof(unittest.TestCase):
    def test_all_proofs_pass_and_leave_nothing_behind(self):
        f = Flotte()
        code, report = f.main()
        self.assertEqual((code, {k: v['ok'] for k, v in report.items()}), (0, {'www': True, 'upload': True, 'offsite': True, 'alarm': True}))
        self.assertEqual(f.deleted, ['uploads/samples/1-x.wav'])
        self.assertTrue(any(ip == IPS['app'] and s.endswith('sample-abc-12xyz\n') for ip, s in f.scripts))
        self.assertIn((IPS['edge'], f'systemctl stop {p.LOAD_UNIT} 2>/dev/null || true'), f.scripts)
        self.assertNotIn('geheim', f.output)

    def test_lost_upload_wrong_copy_and_rejected_alarm_are_red(self):
        code, report = Flotte(lost=True, reject=True, copy='b' * 64).main()
        self.assertEqual((code, {k: v['ok'] for k, v in report.items()}), (1, {'www': True, 'upload': False, 'offsite': False, 'alarm': False}))
        self.assertEqual((report['alarm']['regel'], report['alarm']['abgelehnt']), ('firing', 1))
        self.assertTrue(report['upload']['entfernt'])

    def test_alert_exists_and_load_ends_by_itself(self):
        rules = (ROOT / 'scripts/hetzner/prometheus-alerts.yml').read_text()
        self.assertIn('- alert: ' + p.ALERT, rules)
        self.assertIn('RuntimeMaxSec=', p.LOAD_START)


if __name__ == '__main__':
    unittest.main()
