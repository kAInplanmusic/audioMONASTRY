import importlib.util
from pathlib import Path
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/production/fleet-wake.py'
spec = importlib.util.spec_from_file_location('fleet_wake', SCRIPT)
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)


class FleetWake(unittest.TestCase):
    def run_main(self, states):
        servers = [{'id': i, 'name': n, 'status': s} for i, (n, s) in enumerate(states.items())]
        calls = []

        def api(method, path):
            if method == 'POST':
                calls.append(path)
                servers[int(path.split('/')[1])]['status'] = 'running'
            return {'servers': servers}
        return w.main(api, lambda _s: None, attempts=2), calls

    def test_only_own_servers_that_are_off_are_switched_on(self):
        code, calls = self.run_main({'fremd': 'off', 'audiomonastry-app-1': 'running', 'audiomonastry-sfu-1': 'off',
                                     'audiomonastry-media-1': 'off', 'audiomonastry-edge-1': 'running'})
        self.assertEqual((code, calls), (0, ['servers/2/actions/poweron', 'servers/3/actions/poweron']))

    def test_missing_server_is_reported_and_never_created(self):
        self.assertEqual(self.run_main({'audiomonastry-app-1': 'running'}), (1, []))


if __name__ == '__main__':
    unittest.main()
