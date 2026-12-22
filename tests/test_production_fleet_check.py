import importlib.util
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
import unittest
import urllib.error

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/production/fleet-check.py'
spec = importlib.util.spec_from_file_location('fleet_check', SCRIPT)
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
R2 = {'CFS3_ENDPOINT': 'https://r2.example', 'CFS3_BUCKET': 'b', 'CFS3_ACCESS_KEY': 'geheim-a', 'CFS3_SECRET_KEY': 'geheim-s'}


def answer(code, body=b''):
    def request(*_args):
        raise urllib.error.HTTPError('https://r2.example', code, 'x', {}, io.BytesIO(body))
    return request


class FleetCheck(unittest.TestCase):
    def test_r2_status(self):
        self.assertEqual(c.r2_status(R2, answer(404, b'<Code>NoSuchKey</Code>')), 'ok')
        self.assertEqual(c.r2_status(R2, answer(404, b'<Code>NoSuchBucket</Code>')), 'HTTP 404 NoSuchBucket')
        self.assertEqual(c.r2_status(R2, answer(401, b'<Code>Unauthorized</Code>')), 'HTTP 401 Unauthorized')
        self.assertEqual(c.r2_status({**R2, 'CFS3_BUCKET': ''}), 'fehlt: CFS3_BUCKET')

    def test_report_decides_and_never_prints_secrets(self):
        env = {'STUDIO_ACCESS_TOKEN': 'geheim-t', 'AUDIO_PROD_PROVIDER_ENV': json.dumps(R2), **R2}

        def run(state, open_library=401):
            def fetch(url, token=None):
                if url.endswith('/api/library'):
                    return (200 if token else open_library), b''
                return 200, json.dumps({'supabase': 'ok (service_role)', 'r2': {'state': state}}).encode()
            out = io.StringIO()
            with redirect_stdout(out):
                code = c.main('https://x', env, fetch, lambda _values: 'ok')
            self.assertNotIn('geheim', out.getvalue())
            return code
        self.assertEqual(run('ok'), 0)
        self.assertEqual(run('error'), 1)
        self.assertEqual(run('ok', open_library=200), 1)


if __name__ == '__main__':
    unittest.main()
