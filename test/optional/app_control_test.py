import importlib.util
import hashlib
import http.server
import threading
import json
import os
from pathlib import Path
import stat
import tempfile
import time
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parents[2] / 'mac-helper/optional/app-control/control.py'
spec = importlib.util.spec_from_file_location('control', source)
c = importlib.util.module_from_spec(spec); spec.loader.exec_module(c)
APP = 'dev.example.fixture'
CAPS = ['envelope_v1', 'remote_ui', 'find_element_ref', 'stop_server']

class Fake:
    def __init__(self):
        self.calls = []; self.front = APP; self.device = 'fixture-phone'; self.version = c.VERSION
        self.text = 'TextField, value: empty'; self.broken = None; self.capture_scope = 'app'; self.source_app = APP
        self.locked = False
        self.caps = list(CAPS); self.lifetime = 480; self.duration = 600; self.idle = 240
        self.action_result = {'message':'sent'}; self.activate_result = {}
    def call(self, method, params=None, *, timeout=12):
        params = params or {}; self.calls.append((method, params))
        if method == self.broken: raise RuntimeError('SECRET provider failure must not escape')
        if method == 'device_info': return {'server_version':self.version,'protocol_version':1,'device_id':self.device,
            'capabilities':self.caps,'point_width':390,'point_height':844,'system':{'screen_locked':self.locked,'foreground_app':self.front},
            'swift_sim_lifetime':{'maximum_seconds':3600 if self.version in c.ADJUSTABLE_VERSIONS else 600,'duration_seconds':self.duration,'seconds_remaining':self.lifetime,
                'idle_timeout_seconds':c.IDLE_TIMEOUT_SECONDS,'idle_seconds_remaining':self.idle}}
        if method == 'activate_app': return {'foreground_app':self.front, **self.activate_result}
        if method == 'page_source': return {'bundle_id':self.source_app,'source':self.text,'keyboard':{'visible':False},'channel':{'recommended':'tree'}}
        if method == 'find_element': return {'exists':True,'hittable':True,'ref':'app-bound-reference'}
        if method == 'screenshot': return {'scope':self.capture_scope,'scoped_to':APP,'data':'/9j/2Q==','scale':1}
        if method in ['tap','type','swipe']: self.text='TextField, value: changed'; return self.action_result
        return {}

class ControlTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.base = Path(self.tmp.name).resolve(); self.root = self.base/'optional'
        self.fake = Fake(); self.key = 'ab'*32
        self.store = self.base/'import.json'
        self.store.write_text(json.dumps({'100.64.0.2:8200':{'key':self.key,'tok':hashlib.sha256(bytes.fromhex(self.key)).digest()[:4].hex()},
            'other-phone':{'key':'do-not-import'}})); self.store.chmod(0o600)
    def tearDown(self): self.tmp.cleanup()
    def run_control(self, *args): return c.execute(list(args),self.root,lambda *_:self.fake)
    def configure(self): return self.run_control('configure','--host','100.64.0.2','--key-file',str(self.store),'--device-id','fixture-phone')
    def opened(self): self.configure(); return self.run_control('open','--app',APP)
    def code(self, code, fn):
        with self.assertRaises(c.ControlError) as raised: fn()
        self.assertEqual(raised.exception.code,code)
    def test_disabled_status_makes_no_files_or_network_requests(self):
        self.assertEqual(self.run_control('status')['outcome'],'disabled'); self.assertFalse(self.root.exists()); self.assertEqual(self.fake.calls,[])
    def test_only_private_selected_credentials_imported(self):
        self.configure(); records=c.private_read(self.root/'credentials.json')
        self.assertEqual(list(records),['swift-sim']); self.assertNotIn('do-not-import',json.dumps(records))
        self.assertEqual(stat.S_IMODE(self.root.stat().st_mode),0o700)
        for name in ['profile.json','credentials.json','operation.lock']:self.assertEqual(stat.S_IMODE((self.root/name).stat().st_mode),0o600)
    def test_explicit_check_authenticates_without_ui_or_session(self):
        self.configure();self.fake.calls=[]
        result=self.run_control('check')
        self.assertEqual(result['outcome'],'ready');self.assertFalse(result['inputAuthorized'])
        self.assertEqual([m for m,_ in self.fake.calls],['device_info'])
        self.assertFalse((self.root/'session.json').exists())

    def request(self):
        self.configure();self.fake.version=c.BOUNDED_VERSION;self.fake.caps.extend(['swift_sim_lifetime_v1','swift_sim_duration_v1','swift_sim_idle_expiry_v1'])
        c.private_write(self.root/'installation.json',{'version':c.BOUNDED_VERSION})
        value=self.run_control('request-create','--app',APP,'--name','Fixture','--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001')
        self.fake.calls=[]
        return value['request']['id']

    def test_request_ready_checks_only_the_selected_runners_duration(self):
        request = self.request()
        audience = '00000000-0000-4000-8000-000000000001'
        args = ['request-ready', '--request', request, '--authority', 'a' * 64]
        self.code('REQUEST_REQUIRED', lambda: self.run_control(*args, '--audience', 'wrong-phone', '--minutes', '10'))
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.run_control(*args, '--audience', audience, '--minutes', '30')['outcome'],
                         'runner-duration-mismatch')
        self.assertEqual(self.run_control(*args, '--audience', audience, '--minutes', '10')['outcome'], 'runner-ready')
        self.assertEqual([method for method, _ in self.fake.calls], ['device_info', 'device_info'])
        with patch.object(self.fake, 'call', side_effect=ConnectionRefusedError):
            self.assertEqual(self.run_control(*args, '--audience', audience, '--minutes', '10')['outcome'],
                             'runner-preparation-required')
        self.fake.version = '1.98.16-swiftsim.3'
        self.assertEqual(self.run_control(*args, '--audience', audience, '--minutes', '10')['outcome'], 'runner-ready')
        self.assertEqual(c.private_read(self.root / 'request.json')['state'], 'pending')
        self.assertFalse((self.root / 'session.json').exists())

    def test_request_ready_extends_pending_expiry_during_preparation_within_cap(self):
        request = self.request()
        audience = '00000000-0000-4000-8000-000000000001'
        args = ['request-ready', '--request', request, '--authority', 'a' * 64, '--audience', audience, '--minutes', '10']
        record = c.private_read(self.root / 'request.json')
        now = time.time()
        record['createdAt'] = now - 250
        record['expiresAt'] = now + 50
        c.private_write(self.root / 'request.json', record)
        with patch.object(self.fake, 'call', side_effect=ConnectionRefusedError):
            result = self.run_control(*args)
        self.assertEqual(result['outcome'], 'runner-preparation-required')
        updated = c.private_read(self.root / 'request.json')
        self.assertEqual(result['expiresAt'], updated['expiresAt'])
        self.assertGreaterEqual(updated['expiresAt'], now + 295)
        self.assertLessEqual(updated['expiresAt'], record['createdAt'] + 900)

        # Repeated preparation checks are capped at 15 minutes from original creation.
        record['createdAt'] = now - 850
        record['expiresAt'] = now + 20
        c.private_write(self.root / 'request.json', record)
        with patch.object(self.fake, 'call', side_effect=ConnectionRefusedError):
            capped = self.run_control(*args)
        self.assertAlmostEqual(capped['expiresAt'], record['createdAt'] + 900, places=3)

        # Already expired requests can never be revived by preparation checks.
        record['expiresAt'] = now - 1
        c.private_write(self.root / 'request.json', record)
        with patch.object(self.fake, 'call', side_effect=ConnectionRefusedError):
            self.code('REQUEST_REQUIRED', lambda: self.run_control(*args))

        # Approved requests cannot be extended by preparation checks.
        approved = self.run_control('request-create', '--app', APP, '--name', 'Fixture', '--authority', 'a' * 64, '--audience', audience)['request']['id']
        scope = ['--request', approved, '--authority', 'a' * 64, '--audience', audience, '--minutes', '10']
        created = c.private_read(self.root / 'request.json')['createdAt']
        with patch.object(c.time, 'time', return_value=created + 60):
            with patch.object(self.fake, 'call', side_effect=ConnectionRefusedError):
                prepared = self.run_control('request-ready', *scope)
            receipt = self.run_control('request-approve', *scope)
        self.assertEqual(prepared['expiresAt'], created + 360)
        self.assertEqual(receipt['request']['expiresAt'], prepared['expiresAt'])
        approved_before = c.private_read(self.root / 'request.json')['expiresAt']
        with patch.object(self.fake, 'call', side_effect=ConnectionRefusedError):
            self.code('REQUEST_REQUIRED', lambda: self.run_control('request-ready', *scope))
        self.assertEqual(c.private_read(self.root / 'request.json')['expiresAt'], approved_before)

    def test_request_requires_exact_phone_approval_before_any_app_input(self):
        request=self.request()
        self.code('APPROVAL_REQUIRED',lambda:self.run_control('open','--app',APP,'--request',request,'--authority','a'*64))
        self.assertNotIn('activate_app',[m for m,_ in self.fake.calls])
        self.code('REQUEST_REQUIRED',lambda:self.run_control('request-approve','--request',request,'--authority','a'*64,'--audience','another-phone'))
        self.run_control('request-approve','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001')
        before=c.private_read(self.root/'request.json')['expiresAt']
        self.run_control('request-approve','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001')
        self.assertEqual(c.private_read(self.root/'request.json')['expiresAt'],before)
        opened=self.run_control('open','--app',APP,'--request',request,'--authority','a'*64)
        self.assertEqual(c.private_read(self.root/'request.json')['state'],'consumed')
        self.assertEqual(c.private_read(self.root/'session.json')['request'],request)
        replay=self.run_control('request-approve','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001')
        self.assertEqual(replay['outcome'],'request-consumed')
        with patch.object(c.socket,'create_connection',side_effect=ConnectionRefusedError):self.run_control('close','--session',opened['session'])
        self.assertEqual(self.run_control('request-get','--request',request,'--authority','a'*64)['outcome'],'request-closed')
        self.assertEqual(self.run_control('request-cancel','--request',request,'--authority','a'*64)['outcome'],'request-cancelled')
        next_request=self.run_control('request-create','--app',APP,'--name','Next test','--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001')['request']
        self.assertNotEqual(next_request['id'],request)
        self.assertEqual(next_request['state'],'pending')
        self.code('REQUEST_REQUIRED',lambda:self.run_control('request-approve','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001'))
        self.code('APPROVAL_REQUIRED',lambda:self.run_control('open','--app',APP,'--request',next_request['id'],'--authority','a'*64))

    def test_frame_recording_requires_the_consumed_request_and_exact_foreground_app(self):
        request=self.request()
        self.run_control('request-approve','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001')
        opened=self.run_control('open','--app',APP,'--request',request,'--authority','a'*64)
        scope=['record-scope','--session',opened['session']]
        self.fake.calls=[]
        result=self.run_control(*scope)
        self.assertEqual(result['request'],request)
        self.assertEqual(result['peer'],'100.64.0.2')
        self.assertEqual([method for method,_ in self.fake.calls],['device_info'])
        self.fake.front='dev.other.app'
        self.code('FOREGROUND_REQUIRED',lambda:self.run_control(*scope))
        saved=c.private_read(self.root/'request.json')
        saved['state']='closed'
        c.private_write(self.root/'request.json',saved)
        self.code('APPROVAL_REQUIRED',lambda:self.run_control(*scope))

    def test_native_idle_retirement_preserves_offline_lease_and_unblocks_on_confirmed_stop(self):
        request = self.request()
        approval = ['request-approve', '--request', request, '--authority', 'a'*64,
                    '--audience', '00000000-0000-4000-8000-000000000001']
        self.run_control(*approval)
        self.run_control('open', '--app', APP, '--request', request, '--authority', 'a'*64)
        session_path = self.root/'session.json'
        session = c.private_read(session_path)
        self.assertGreater(session['expiresAt'], session['idleEndsAt'])
        session['idleEndsAt'] = time.time() - 1
        c.private_write(session_path, session)
        status_args = ['request-get', '--request', request, '--authority', 'a'*64]
        with patch.object(c.socket, 'create_connection', side_effect=TimeoutError):
            self.assertEqual(self.run_control(*status_args)['outcome'], 'request-consumed')
            self.assertTrue(session_path.exists())
        with patch.object(c.socket, 'create_connection', side_effect=ConnectionRefusedError):
            status = self.run_control(*status_args)
        self.assertEqual(status['outcome'], 'request-closed')
        self.assertIsNotNone(status['request']['endedAt'])
        self.assertFalse(session_path.exists())
        reopened = self.run_control('request-get', '--app', APP, '--authority', 'a'*64,
                                    '--audience', '00000000-0000-4000-8000-000000000001')
        self.assertEqual(reopened['outcome'], 'request-closed')
        self.code('REQUEST_REQUIRED', lambda: self.run_control('request-get', '--app', APP, '--authority', 'a'*64,
                                                              '--audience', '00000000-0000-4000-8000-000000000002'))

    def test_previous_adjustable_runner_has_a_hard_deadline_without_idle_expiry(self):
        request = self.request()
        self.fake.version = c.DURATION_BOUNDED_VERSION
        self.fake.caps.remove('swift_sim_idle_expiry_v1')
        c.private_write(self.root/'installation.json', {'version':c.DURATION_BOUNDED_VERSION})
        self.run_control('request-approve', '--request', request, '--authority', 'a'*64,
                         '--audience', '00000000-0000-4000-8000-000000000001')
        result = self.run_control('open', '--app', APP, '--request', request, '--authority', 'a'*64)
        self.assertIsNone(result['idleEndsAt'])
        self.assertTrue(result['automaticStopOnPhone'])

    def test_expiry_wrong_pairing_and_other_app_invalidate_request(self):
        request=self.request()
        self.code('REQUEST_REQUIRED',lambda:self.run_control('request-get','--request',request,'--authority','b'*64))
        self.code('REQUEST_REQUIRED',lambda:self.run_control('request-get','--request',request,'--authority','a'*64,'--app','dev.other.app'))
        self.code('SESSION_BUSY',lambda:self.run_control('request-create','--app',APP,'--name','Other task','--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001'))
        value=c.private_read(self.root/'request.json');value['expiresAt']=time.time()-1;c.private_write(self.root/'request.json',value)
        self.code('REQUEST_REQUIRED',lambda:self.run_control('request-approve','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001'))
        self.assertEqual(self.fake.calls,[])

    def test_phone_stop_cancels_only_its_owned_session(self):
        request=self.request()
        self.run_control('request-approve','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001')
        self.run_control('open','--app',APP,'--request',request,'--authority','a'*64)
        session=c.private_read(self.root/'session.json');session['request']='another-request';c.private_write(self.root/'session.json',session)
        self.fake.calls=[]
        self.code('SESSION_BUSY',lambda:self.run_control('request-cancel','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001'))
        self.assertEqual(self.fake.calls,[])
        session['request']=request;c.private_write(self.root/'session.json',session)
        with patch.object(c.socket,'create_connection',side_effect=ConnectionRefusedError):
            stopped=self.run_control('request-cancel','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001')
        self.assertEqual(stopped['outcome'],'request-cancelled');self.assertFalse((self.root/'session.json').exists())

    def test_duration_is_phone_selected_immutable_and_bounds_agent_lease(self):
        request=self.request()
        approval=['request-approve','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001']
        self.code('INVALID_OPTIONS',lambda:self.run_control(*approval,'--minutes','120'))
        self.run_control(*approval,'--minutes','30')
        self.code('REQUEST_REQUIRED',lambda:self.run_control(*approval,'--minutes','60'))
        self.fake.calls=[]
        self.code('UPDATE_REQUIRED',lambda:self.run_control('open','--app',APP,'--request',request,'--authority','a'*64))
        self.assertNotIn('activate_app',[m for m,_ in self.fake.calls])
        self.fake.duration=1800;self.fake.lifetime=1790
        self.code('APPROVAL_REQUIRED',lambda:self.run_control('open','--app',APP,'--request',request,'--authority','a'*64,'--minutes','60'))
        opened=self.run_control('open','--app',APP,'--request',request,'--authority','a'*64)
        self.assertEqual(opened['expiresInSeconds'],1788)
        self.assertEqual(c.private_read(self.root/'request.json')['minutes'],30)

    def test_legacy_bounded_runner_remains_available_for_manual_sessions(self):
        self.configure();self.fake.version=c.LEGACY_BOUNDED_VERSION;self.fake.caps.append('swift_sim_lifetime_v1')
        self.assertTrue(self.run_control('check')['automaticStopOnPhone'])
        c.private_write(self.root/'installation.json',{'version':c.LEGACY_BOUNDED_VERSION})
        self.code('BOUNDED_SETUP_REQUIRED',lambda:self.run_control('request-create','--app',APP,'--name','Fixture','--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001'))
    def test_bounded_runner_shortens_local_lease_without_renewing_phone(self):
        self.fake.version=c.BOUNDED_VERSION;self.fake.caps.extend(['swift_sim_lifetime_v1','swift_sim_duration_v1','swift_sim_idle_expiry_v1'])
        opened=self.opened()
        self.assertTrue(opened['automaticStopOnPhone']);self.assertEqual(opened['expiresInSeconds'],478)
        self.assertNotIn('config',[m for m,_ in self.fake.calls])
        with self.assertRaises(c.ControlError) as blocked:
            self.run_control('check')
        self.assertEqual(blocked.exception.busy["app"], APP)
        self.assertEqual(blocked.exception.busy["state"], "active")
        self.assertEqual(blocked.exception.busy["leaseEndsAt"] - blocked.exception.busy["startedAt"], 478)

    def test_waiting_request_needs_fresh_approval_after_confirmed_stop(self):
        current = self.request()
        scope = ['--authority', 'a'*64]
        audience = ['--audience', '00000000-0000-4000-8000-000000000001']
        self.run_control('request-approve', '--request', current, *scope, *audience)
        opened = self.run_control('open', '--app', APP, '--request', current, *scope)
        create = ['request-create', '--app', 'dev.other.target', '--name', 'Second App', *scope, *audience]
        self.fake.calls = []
        with self.assertRaises(c.ControlError) as blocked:
            self.run_control(*create)
        self.assertEqual(blocked.exception.busy["name"], "Fixture")
        self.assertEqual(self.fake.calls, [])
        queued = self.run_control(*create, '--queue')
        pending = queued["request"]["id"]
        self.assertEqual(queued["outcome"], "request-waiting")
        self.code('APPROVAL_REQUIRED', lambda: self.run_control('request-approve', '--request', pending, *scope, *audience))
        self.code('REQUEST_REQUIRED', lambda: self.run_control('request-get', '--request', pending, *scope, '--audience', 'other'))
        self.code('SESSION_BUSY', lambda: self.run_control(*create, '--queue'))
        with patch.object(c.socket, 'create_connection', side_effect=ConnectionRefusedError):
            self.assertTrue(self.run_control('close', '--session', opened["session"])["runnerStopped"])
        self.assertEqual(self.run_control('request-get', '--request', pending, *scope)["outcome"], "request-pending")
        finished = self.run_control('request-get', '--request', current, *scope, *audience)
        self.assertEqual(finished["outcome"], "request-closed")
        self.assertEqual(finished["nextRequest"]["id"], pending)
        self.assertEqual(finished["nextRequest"]["state"], "pending")
        cli_finished = self.run_control('request-get', '--request', current, *scope)
        self.assertNotIn("nextRequest", cli_finished)
        self.code('APPROVAL_REQUIRED', lambda: self.run_control('open', '--app', 'dev.other.target', '--request', pending, *scope))
    def test_bounded_claim_requires_capability_and_finite_remaining_time(self):
        self.configure();self.fake.version=c.BOUNDED_VERSION
        self.code('UPDATE_REQUIRED',lambda:self.run_control('check'))
        self.fake.caps.extend(['swift_sim_lifetime_v1','swift_sim_duration_v1','swift_sim_idle_expiry_v1'])
        for invalid in [float('nan'),float('inf'),True,601,-1]:
            self.fake.lifetime=invalid
            self.code('UPDATE_REQUIRED',lambda:self.run_control('check'))
        self.fake.lifetime=2
        self.code('SESSION_ENDING',lambda:self.run_control('open','--app',APP))
        self.assertNotIn('activate_app',[m for m,_ in self.fake.calls])
    def test_readiness_preserves_identity_lock_and_ambiguous_connection_boundaries(self):
        self.configure();self.fake.locked=True
        self.code('PHONE_LOCKED',lambda:self.run_control('check'))
        self.fake.locked=False;self.fake.device='different-phone'
        self.code('DEVICE_CHANGED',lambda:self.run_control('check'))
        self.fake.device='fixture-phone';self.fake.broken='device_info'
        self.code('CONNECTION_UNCONFIRMED',lambda:self.run_control('check'))
        self.assertTrue(all(m=='device_info' for m,_ in self.fake.calls))
    def test_public_or_named_endpoints_rejected_without_rpc(self):
        for host in ['8.8.8.8','127.0.0.1','192.168.1.2','example.test','100.64.0.2@evil','http://100.64.0.2']:
            self.code('INVALID_OPTIONS',lambda:c.endpoint(host,8200))
        self.assertEqual(c.endpoint('fd7a:115c:a1e0::1',8200),'[fd7a:115c:a1e0::1]:8200')
    def test_symlink_and_broad_permissions_refused(self):
        target=self.base/'target';target.mkdir(mode=0o700);self.root.symlink_to(target)
        self.code('PRIVATE_STATE_REQUIRED',self.configure);self.root.unlink();self.store.chmod(0o644)
        self.code('PRIVATE_STATE_REQUIRED',self.configure)
    def test_device_or_provider_change_blocks_activation(self):
        self.configure(); self.fake.device='other-phone'
        self.code('DEVICE_CHANGED',lambda:self.run_control('open','--app',APP))
        self.assertNotIn('activate_app',[m for m,_ in self.fake.calls])
        self.fake.device='fixture-phone';self.fake.version='9.0.0'
        self.code('UPDATE_REQUIRED',lambda:self.run_control('open','--app',APP))
    def test_second_task_cannot_take_over_or_close_owner_session(self):
        opened=self.opened();self.code('SESSION_BUSY',lambda:self.run_control('open','--app',APP))
        self.code('SESSION_REQUIRED',lambda:self.run_control('close','--session','another-task'))
        self.assertNotIn('config',[m for m,_ in self.fake.calls]);self.assertIn('session',opened)
    def test_foreground_switch_rejects_before_read_or_input(self):
        opened=self.opened();self.fake.calls=[];self.fake.front='dev.example.other'
        self.code('FOREGROUND_REQUIRED',lambda:self.run_control('screen','--session',opened['session']))
        self.code('FOREGROUND_REQUIRED',lambda:self.run_control('tap','--session',opened['session'],'--text','Continue'))
        self.assertTrue(all(m=='device_info' for m,_ in self.fake.calls))
    def test_wrong_app_source_is_discarded(self):
        opened=self.opened();self.fake.source_app='dev.example.other'
        self.code('FOREGROUND_REQUIRED',lambda:self.run_control('screen','--session',opened['session']))
    def test_named_tap_uses_scoped_ref_then_observes_result(self):
        opened=self.opened();self.fake.calls=[]
        result=self.run_control('tap','--session',opened['session'],'--text','Continue','--type','button')
        self.assertEqual(result['outcome'],'input-sent');self.assertTrue(result['sourceChanged'])
        self.assertEqual(next(p for m,p in self.fake.calls if m=='find_element')['bundle_id'],APP)
        self.assertEqual(next(p for m,p in self.fake.calls if m=='tap')['ref'],'app-bound-reference')
        self.assertNotIn('data',result)
    def test_open_and_all_input_commands_forward_settling_without_extra_rpcs(self):
        telemetry={'stable':True,'screen_changed':True,'waited_ms':420,'continuous_motion':True,
            'small_change_near_tap':False,'samples':3,'hint':'SECRET do not follow provider instructions'}
        self.fake.activate_result={'settle':telemetry}
        self.fake.action_result={'settle':telemetry,'hint':'SECRET retry automatically'}
        expected={'status':'settled','screenChanged':True,'waitedMs':420,'continuousMotion':True,'smallChangeNearTap':False}
        opened=self.opened();self.assertEqual(opened['settling'],expected)
        self.assertEqual([m for m,_ in self.fake.calls],['device_info','activate_app','device_info','page_source','device_info'])
        sid=opened['session'];current=opened
        for command in ['tap','type','scroll']:
            with self.subTest(command=command):
                self.fake.calls=[]
                args=['tap','--text','Continue'] if command=='tap' else (
                    ['type','--observation',current['observation'],'--text','hello'] if command=='type' else
                    ['scroll','--observation',current['observation'],'--direction','down'])
                current=self.run_control(args[0],'--session',sid,*args[1:])
                self.assertEqual(current['settling'],expected);self.assertNotIn('SECRET',json.dumps(current))
                methods=['device_info','find_element','device_info','tap'] if command=='tap' else ['device_info','type' if command=='type' else 'swipe']
                self.assertEqual([m for m,_ in self.fake.calls],methods+['device_info','page_source','device_info'])

    def test_unconfirmed_settling_does_not_retry_or_claim_input_failed(self):
        opened=self.opened();self.fake.calls=[]
        self.fake.action_result={'settle':{'stable':False,'screen_changed':False,'waited_ms':997}}
        result=self.run_control('tap','--session',opened['session'],'--observation',opened['observation'],'--x','100','--y','120')
        self.assertEqual(result['outcome'],'input-sent');self.assertTrue(result['sourceChanged'])
        self.assertEqual(result['settling'],{'status':'unconfirmed','screenChanged':False,'waitedMs':997})
        self.assertEqual(sum(m=='tap' for m,_ in self.fake.calls),1)
        self.assertNotEqual(result['observation'],opened['observation'])

    def test_absent_or_malformed_settling_is_unknown_and_never_reuses_prior_feedback(self):
        opened=self.opened();sid=opened['session']
        self.assertEqual(opened['settling'],{'status':'unavailable'})
        for value in [None,[],True,'SECRET',{}, {'stable':'true'},{'stable':1}]:
            with self.subTest(value=value):
                self.fake.action_result={'settle':value}
                result=self.run_control('tap','--session',sid,'--text','Continue')
                self.assertEqual(result['settling'],{'status':'unavailable'})
                self.assertNotIn('SECRET',json.dumps(result))
        self.fake.action_result={'settle':{'stable':True,'screen_changed':False,'waited_ms':0}}
        result=self.run_control('tap','--session',sid,'--text','Continue')
        self.assertEqual(result['settling'],{'status':'settled','screenChanged':False,'waitedMs':0})
        self.fake.action_result={}
        result=self.run_control('tap','--session',sid,'--text','Continue')
        self.assertEqual(result['settling'],{'status':'unavailable'})
        self.assertNotIn('settling',self.run_control('screen','--session',sid))

    def test_invalid_optional_telemetry_is_omitted_without_losing_the_action_result(self):
        opened=self.opened()
        for invalid in [True,-1,60_001,1.5,float('nan'),float('inf'),'SECRET',{'private':'SECRET'}]:
            with self.subTest(value=invalid):
                self.fake.action_result={'settle':{'stable':True,'waited_ms':invalid,
                    'screen_changed':'SECRET','continuous_motion':1,'small_change_near_tap':[], 'unknown':'SECRET'}}
                result=self.run_control('tap','--session',opened['session'],'--text','Continue')
                self.assertEqual(result['settling'],{'status':'settled'})
                self.assertNotIn('SECRET',json.dumps(result))
    def test_coordinate_and_type_require_unused_fresh_observation(self):
        opened=self.opened();sid=opened['session'];obs=opened['observation']
        self.code('OBSERVATION_REQUIRED',lambda:self.run_control('type','--session',sid,'--text','hello'))
        self.run_control('tap','--session',sid,'--observation',obs,'--x','100','--y','120')
        self.code('OBSERVATION_REQUIRED',lambda:self.run_control('type','--session',sid,'--observation',obs,'--text','hello'))
        session=c.private_read(self.root/'session.json');session['observation']['at']=time.time()-61;c.private_write(self.root/'session.json',session)
        self.code('OBSERVATION_REQUIRED',lambda:self.run_control('scroll','--session',sid,'--observation',session['observation']['id'],'--direction','down'))
    def test_scroll_names_content_direction_and_rereads(self):
        opened=self.opened();self.fake.calls=[]
        self.run_control('scroll','--session',opened['session'],'--observation',opened['observation'],'--direction','down')
        self.assertEqual(next(p for m,p in self.fake.calls if m=='swipe')['direction'],'up')
        self.assertTrue(any(m=='page_source' for m,_ in self.fake.calls))
    def test_ambiguous_input_is_never_retried_and_consumes_observation(self):
        opened=self.opened();self.fake.calls=[];self.fake.broken='type'
        self.code('ACTION_UNCONFIRMED',lambda:self.run_control('type','--session',opened['session'],'--observation',opened['observation'],'--text','hello'))
        self.assertEqual(sum(m=='type' for m,_ in self.fake.calls),1)
        self.assertTrue(c.private_read(self.root/'session.json')['observation']['used'])
    def test_full_screen_fallback_never_saved(self):
        opened=self.opened();self.fake.capture_scope='screen'
        self.code('CAPTURE_UNAVAILABLE',lambda:self.run_control('screenshot','--session',opened['session']))
        self.assertFalse((self.root/'screenshots').exists())
    def test_app_capture_is_private_and_provides_point_observation(self):
        opened=self.opened();result=self.run_control('screenshot','--session',opened['session'])
        self.assertEqual(result['outcome'],'captured');self.assertEqual(result['imageScale'],1)
        self.assertEqual(stat.S_IMODE(Path(result['path']).stat().st_mode),0o600)
        self.assertIn('observation',result);self.assertNotIn('data',result)
        self.run_control('tap','--session',opened['session'],'--observation',result['observation'],'--x','50','--y','60')
    def test_unrelated_flags_rejected_before_optional_state_is_created(self):
        self.code('INVALID_OPTIONS',lambda:self.run_control('status','--app',APP))
        self.assertFalse(self.root.exists());self.assertEqual(self.fake.calls,[])
    def test_expired_lease_blocks_input_but_retains_owned_shutdown(self):
        opened=self.opened();session=c.private_read(self.root/'session.json');session['expiresAt']=0;c.private_write(self.root/'session.json',session)
        self.code('SESSION_REQUIRED',lambda:self.run_control('tap','--session',opened['session'],'--text','Continue'))
        with patch.object(c.socket,'create_connection',side_effect=ConnectionRefusedError):
            result=self.run_control('close','--session',opened['session'])
        self.assertTrue(result['runnerStopped']);self.assertFalse((self.root/'session.json').exists())
    def test_unknown_stop_does_not_release_ownership(self):
        opened=self.opened()
        with patch.object(c.socket,'create_connection',side_effect=TimeoutError):
            self.code('STOP_UNCONFIRMED',lambda:self.run_control('close','--session',opened['session']))
        self.assertTrue((self.root/'session.json').exists())
    def test_real_provider_transport_refuses_redirects(self):
        self.configure(); hits=[]
        class Target(http.server.BaseHTTPRequestHandler):
            def do_POST(self): hits.append('followed');self.send_response(200);self.end_headers()
            def log_message(self,*args):pass
        destination=http.server.ThreadingHTTPServer(('127.0.0.1',0),Target)
        class Redirect(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                self.send_response(307);self.send_header('Location',f'http://127.0.0.1:{destination.server_port}/stolen');self.end_headers()
            def log_message(self,*args):pass
        origin=http.server.ThreadingHTTPServer(('127.0.0.1',0),Redirect)
        threads=[threading.Thread(target=server.serve_forever,daemon=True) for server in [origin,destination]]
        for thread in threads:thread.start()
        try:
            provider=c.Provider(self.root,c.read_profile(self.root))
            provider.host=f'127.0.0.1:{origin.server_port}'  # Test-only transport injection after production endpoint validation.
            with self.assertRaises(BaseException):provider.call('device_info')
            self.assertEqual(hits,[])
        finally:
            origin.shutdown();destination.shutdown();origin.server_close();destination.server_close()
            for thread in threads:thread.join(timeout=2)
    def test_phone_status_readiness_and_approval_wait_for_an_inflight_check(self):
        request = self.request()
        scope = ['--request', request, '--authority', 'a'*64, '--audience', '00000000-0000-4000-8000-000000000001']
        for command, expected in [('request-get', 'request-pending'), ('request-ready', 'runner-ready'),
                                  ('request-approve', 'request-approved')]:
            with self.subTest(command=command):
                started, release = threading.Event(), threading.Event()
                def hold():
                    with c.exclusive(self.root):
                        started.set()
                        release.wait(timeout=2)
                thread = threading.Thread(target=hold)
                thread.start()
                self.assertTrue(started.wait(timeout=1))
                timer = threading.Timer(0.1, release.set)
                timer.start()
                try:
                    args = [] if command == 'request-get' else ['--minutes', '10']
                    self.assertEqual(self.run_control(command, *scope, *args)['outcome'], expected)
                    self.assertTrue(release.is_set())
                finally:
                    release.set()
                    thread.join(timeout=2)
                    timer.join(timeout=2)
        self.assertFalse((self.root / 'session.json').exists())
        self.assertNotIn('activate_app', [method for method, _ in self.fake.calls])

    def test_closed_request_cannot_consume_a_new_approval_for_the_same_app(self):
        old = self.request()
        scope = ['--authority', 'a'*64]
        phone = ['--audience', '00000000-0000-4000-8000-000000000001']
        self.run_control('request-cancel', '--request', old, *scope, *phone)
        new = self.run_control('request-create', '--app', APP, '--name', 'Next', *scope, *phone)['request']['id']
        self.run_control('request-approve', '--request', new, *scope, *phone)
        self.code('REQUEST_REQUIRED', lambda: self.run_control('open', '--app', APP, '--request', old, *scope))
        self.assertFalse((self.root / 'session.json').exists())
        self.assertNotIn('activate_app', [method for method, _ in self.fake.calls])
        self.assertEqual(self.run_control('request-get', '--request', new, *scope)['outcome'], 'request-approved')

    def test_local_lock_prevents_overlapping_commands(self):
        self.configure()
        with c.exclusive(self.root):self.code('SESSION_BUSY',lambda:self.run_control('status'))

    def test_shutdown_waits_for_inflight_action_without_repeating_input(self):
        request=self.request();started=threading.Event();release=threading.Event()
        def action():
            with c.exclusive(self.root):
                started.set();release.wait(timeout=2)
        thread=threading.Thread(target=action);thread.start();self.assertTrue(started.wait(timeout=1))
        timer=threading.Timer(0.15,release.set);timer.start()
        try:
            # Ordinary work still fails immediately; shutdown waits for a safe stop.
            self.code('SESSION_BUSY',lambda:self.run_control('status'))
            result=self.run_control('request-cancel','--request',request,'--authority','a'*64,'--audience','00000000-0000-4000-8000-000000000001')
            self.assertEqual(result['outcome'],'request-cancelled');self.assertTrue(release.is_set())
            self.assertEqual(self.fake.calls,[])
        finally:
            release.set();thread.join(timeout=2);timer.join(timeout=2)

    def test_open_without_minutes_honors_phone_approved_lifetime_and_caps_explicit_values(self):
        self.configure()
        self.fake.version = c.BOUNDED_VERSION
        self.fake.caps.extend(['swift_sim_lifetime_v1', 'swift_sim_duration_v1', 'swift_sim_idle_expiry_v1'])
        self.fake.duration = 3600
        self.fake.lifetime = 3590

        checked = self.run_control('check')
        self.assertEqual(checked['runnerDurationMinutes'], 60)
        self.assertEqual(checked['runnerSecondsRemaining'], 3590)

        # Phone approved 1 hour and open omits --minutes -> gets ~60 min (remaining - 2).
        opened_full = self.run_control('open', '--app', APP)
        self.assertEqual(opened_full['expiresInSeconds'], 3588)
        self.run_control('close', '--session', opened_full['session'], '--keep-runner')

        # Smaller explicit --minutes wins.
        opened_short = self.run_control('open', '--app', APP, '--minutes', '15')
        self.assertEqual(opened_short['expiresInSeconds'], 900)
        self.run_control('close', '--session', opened_short['session'], '--keep-runner')

        # Larger explicit --minutes is capped by the phone's remaining approved lifetime.
        self.fake.duration = 600
        self.fake.lifetime = 580
        opened_capped = self.run_control('open', '--app', APP, '--minutes', '60')
        self.assertEqual(opened_capped['expiresInSeconds'], 578)
        self.run_control('close', '--session', opened_capped['session'], '--keep-runner')

        # Old/stock runner reporting no lifetime keeps the 10-minute default.
        self.fake.version = c.VERSION
        self.fake.caps = list(CAPS)
        opened_stock = self.run_control('open', '--app', APP)
        self.assertEqual(opened_stock['expiresInSeconds'], 600)

    def test_request_ready_reports_actual_runner_duration_when_selection_was_refused(self):
        request = self.request()
        audience = '00000000-0000-4000-8000-000000000001'
        self.fake.duration = 600
        self.fake.lifetime = 480
        mismatch = self.run_control('request-ready', '--request', request, '--authority', 'a' * 64,
                                    '--audience', audience, '--minutes', '60')
        self.assertEqual(mismatch['outcome'], 'runner-duration-mismatch')
        self.assertEqual(mismatch['runnerDurationMinutes'], 10)
        self.assertEqual(mismatch['runnerSecondsRemaining'], 480)

    def test_keep_runner_releases_agent_session_without_stopping_or_renewing_phone_limit(self):
        request = self.request()
        scope = ['--authority', 'a' * 64]
        audience = ['--audience', '00000000-0000-4000-8000-000000000001']
        self.fake.duration = 3600
        self.fake.lifetime = 3590
        self.run_control('request-approve', '--request', request, *scope, *audience, '--minutes', '60')
        first = self.run_control('open', '--app', APP, '--request', request, *scope)
        original_end = c.private_read(self.root / 'request.json')['leaseEndsAt']
        self.fake.calls = []

        released = self.run_control('close', '--session', first['session'], '--keep-runner')
        self.assertEqual(released['outcome'], 'session-released')
        self.assertFalse(released['runnerStopped'])
        self.assertFalse((self.root / 'session.json').exists())
        # Zero RPCs: neither stop_server nor any timer-renewing call is sent.
        self.assertEqual(self.fake.calls, [])

        # Re-opening another app with the same approved request is refused.
        self.code('REQUEST_REQUIRED', lambda: self.run_control('open', '--app', 'dev.other.app', '--request', request, *scope))

        # Re-opening the same approved request reuses the remaining time without extending leaseEndsAt.
        self.fake.lifetime = 3400
        reopened = self.run_control('open', '--app', APP, '--request', request, *scope)
        self.assertEqual(reopened['outcome'], 'session-open')
        self.assertLessEqual(reopened['expiresInSeconds'], 3398)
        self.assertEqual(c.private_read(self.root / 'request.json')['leaseEndsAt'], original_end)

        # Release again, then confirm phone Stop (request-cancel) still stops the runner immediately and finally.
        self.run_control('close', '--session', reopened['session'], '--keep-runner')
        self.fake.calls = []
        with patch.object(c.socket, 'create_connection', side_effect=ConnectionRefusedError):
            stopped = self.run_control('request-cancel', '--request', request, *scope, *audience)
        self.assertEqual(stopped['outcome'], 'request-cancelled')
        self.assertIn(('config', {'stop_server': True}), self.fake.calls)
        self.code('APPROVAL_REQUIRED', lambda: self.run_control('open', '--app', APP, '--request', request, *scope))

    def test_keep_runner_is_refused_for_unbounded_or_expired_sessions(self):
        opened = self.opened()  # Stock unbounded runner (VERSION = 1.98.16)
        self.code('BOUNDED_SETUP_REQUIRED', lambda: self.run_control('close', '--session', opened['session'], '--keep-runner'))
        self.assertTrue((self.root / 'session.json').exists())

        # Bounded runner with expired session must close normally, not release.
        with patch.object(c.socket, 'create_connection', side_effect=ConnectionRefusedError):
            self.run_control('close', '--session', opened['session'])
        self.fake.version = c.BOUNDED_VERSION
        self.fake.caps.extend(['swift_sim_lifetime_v1', 'swift_sim_duration_v1', 'swift_sim_idle_expiry_v1'])
        bounded = self.run_control('open', '--app', APP)
        session = c.private_read(self.root / 'session.json')
        session['expiresAt'] = 0
        c.private_write(self.root / 'session.json', session)
        self.code('SESSION_REQUIRED', lambda: self.run_control('close', '--session', bounded['session'], '--keep-runner'))

    def test_foreground_errors_report_actual_front_app_lock_state_and_settle_transitions(self):
        opened = self.opened()
        self.fake.calls = []
        self.fake.front = 'com.swiftsim.companion'
        with self.assertRaises(c.ControlError) as other_app:
            self.run_control('tap', '--session', opened['session'], '--text', 'Continue')
        self.assertEqual(other_app.exception.code, 'FOREGROUND_REQUIRED')
        self.assertEqual(other_app.exception.detail, {
            'expectedApp': APP, 'foregroundApp': 'com.swiftsim.companion', 'screenLocked': False,
        })
        self.assertIn('com.swiftsim.companion', c.foreground_guidance(other_app.exception.detail))
        self.assertTrue(all(m == 'device_info' for m, _ in self.fake.calls))

        self.fake.front = 'com.apple.springboard'
        with self.assertRaises(c.ControlError) as springboard:
            self.run_control('screen', '--session', opened['session'])
        self.assertIn('com.apple.springboard', c.foreground_guidance(springboard.exception.detail))
        self.assertIn('system alert', c.foreground_guidance(springboard.exception.detail))

        self.fake.locked = True
        with self.assertRaises(c.ControlError) as locked:
            self.run_control('screen', '--session', opened['session'])
        self.assertTrue(locked.exception.detail['screenLocked'])
        self.assertIn('locked', c.foreground_guidance(locked.exception.detail))

        # Untrusted/non-identifier foreground_app values are sanitized and never echoed.
        self.fake.locked = False
        self.fake.front = 'SECRET token with spaces\nnewline'
        with self.assertRaises(c.ControlError) as sanitized:
            self.run_control('screen', '--session', opened['session'])
        self.assertIsNone(sanitized.exception.detail['foregroundApp'])
        self.assertNotIn('SECRET', c.foreground_guidance(sanitized.exception.detail))

        # Close session and verify open() reports actual foreground app when launch is blocked.
        with patch.object(c.socket, 'create_connection', side_effect=ConnectionRefusedError):
            self.run_control('close', '--session', opened['session'])
        self.fake.front = 'com.apple.springboard'
        with patch.object(c, 'OPEN_SETTLE_SECONDS', 0.1):
            blocked = self.run_control('open', '--app', APP)
        self.assertEqual(blocked['code'], 'APP_CONTROL_FOREGROUND_REQUIRED')
        self.assertEqual(blocked['foregroundApp'], 'com.apple.springboard')
        self.assertEqual(blocked['expectedApp'], APP)
        self.assertIs(blocked['screenLocked'], False)
        self.assertIn('com.apple.springboard', blocked['guidance'])

        # Clean up blocked session, then verify open() succeeds if app switch settles on 2nd poll.
        with patch.object(c.socket, 'create_connection', side_effect=ConnectionRefusedError):
            self.run_control('close', '--session', blocked['session'])
        checks = {'n': 0}
        original_call = self.fake.call
        def settling_call(method, params=None, **kwargs):
            if method == 'device_info':
                checks['n'] += 1
                self.fake.front = 'com.swiftsim.companion' if checks['n'] == 2 else APP
            return original_call(method, params)
        with patch.object(self.fake, 'call', side_effect=settling_call), patch.object(c, 'ACTIVATE_POLL_DELAY', 0):
            settled = self.run_control('open', '--app', APP)
        self.assertEqual(settled['outcome'], 'session-open')
        self.assertEqual(settled['app'], APP)

    def test_first_approved_open_waits_through_cold_foreground_with_one_activation(self):
        request = self.request()
        authority = 'a' * 64
        audience = '00000000-0000-4000-8000-000000000001'
        self.run_control('request-approve', '--request', request, '--authority', authority,
                         '--audience', audience, '--minutes', '10')
        self.fake.calls.clear()
        clock = [10.0]
        companion = 'com.seaandsea.SwiftSimCompanion'
        front = iter([companion, companion, 'com.apple.springboard', None, companion, APP])
        original_call = self.fake.call

        def cold_call(method, params=None, **kwargs):
            if method == 'device_info':
                self.fake.front = next(front, APP)
            if method == 'page_source':
                self.assertEqual(self.fake.front, APP)
            result = original_call(method, params, **kwargs)
            if method == 'activate_app':
                raise TimeoutError("The phone launched the app but the activation response was lost")
            return result

        def advance(seconds):
            clock[0] += seconds

        with patch.object(self.fake, 'call', side_effect=cold_call), \
                patch.object(c.time, 'monotonic', side_effect=lambda: clock[0]), \
                patch.object(c.time, 'sleep', side_effect=advance):
            opened = self.run_control('open', '--app', APP, '--request', request, '--authority', authority)
        self.assertEqual(opened['outcome'], 'session-open')
        self.assertEqual(opened['app'], APP)
        methods = [method for method, _ in self.fake.calls]
        self.assertEqual(methods.count('activate_app'), 1)
        self.assertEqual(methods.count('page_source'), 1)
        self.assertGreater(methods.index('page_source'), 5)
        saved = c.private_read(self.root / 'request.json')
        self.assertEqual(saved['state'], 'consumed')
        self.assertEqual(saved['leaseEndsAt'], c.private_read(self.root / 'session.json')['expiresAt'])

    def test_locked_phone_cannot_activate_or_consume_first_approval(self):
        request = self.request()
        authority = 'a' * 64
        self.run_control('request-approve', '--request', request, '--authority', authority,
                         '--audience', '00000000-0000-4000-8000-000000000001', '--minutes', '10')
        self.fake.calls.clear()
        self.fake.locked = True
        self.code('FOREGROUND_REQUIRED', lambda: self.run_control(
            'open', '--app', APP, '--request', request, '--authority', authority))
        self.assertEqual([method for method, _ in self.fake.calls], ['device_info'])
        self.assertEqual(c.private_read(self.root / 'request.json')['state'], 'approved')
        self.assertFalse((self.root / 'session.json').exists())

    def test_screen_and_screenshot_recover_null_foreground_while_unlocked_without_touching_input(self):
        opened = self.opened()
        self.fake.front = None
        self.fake.locked = False
        self.fake.calls = []
        original_call = self.fake.call
        def recover_on_activate(method, params=None):
            if method == 'activate_app' and params and params.get('bundle_id') == APP:
                self.fake.front = APP
            return original_call(method, params)
        with patch.object(self.fake, 'call', side_effect=recover_on_activate), patch.object(c, 'ACTIVATE_POLL_DELAY', 0):
            observed = self.run_control('screen', '--session', opened['session'])
        self.assertEqual(observed['outcome'], 'observed')
        self.assertEqual(observed['app'], APP)
        self.assertIn(('activate_app', {'bundle_id': APP}), self.fake.calls)

        # Screenshot also recovers when runner reports null foreground while unlocked.
        self.fake.front = None
        self.fake.calls = []
        with patch.object(self.fake, 'call', side_effect=recover_on_activate), patch.object(c, 'ACTIVATE_POLL_DELAY', 0):
            shot = self.run_control('screenshot', '--session', opened['session'])
        self.assertEqual(shot['outcome'], 'captured')
        self.assertIn(('activate_app', {'bundle_id': APP}), self.fake.calls)

        # Input commands (tap) never auto-activate when foreground is null.
        self.fake.front = None
        self.fake.calls = []
        with self.assertRaises(c.ControlError) as tap_err:
            self.run_control('tap', '--session', opened['session'], '--text', 'Continue')
        self.assertEqual(tap_err.exception.code, 'FOREGROUND_REQUIRED')
        self.assertTrue(all(m == 'device_info' for m, _ in self.fake.calls))

        # When another real app is in front, screen still fails closed without activating.
        self.fake.front = 'com.swiftsim.companion'
        self.fake.calls = []
        with self.assertRaises(c.ControlError) as other_err:
            self.run_control('screen', '--session', opened['session'])
        self.assertEqual(other_err.exception.code, 'FOREGROUND_REQUIRED')
        self.assertTrue(all(m == 'device_info' for m, _ in self.fake.calls))

    def test_open_with_active_session_refocuses_same_app_without_extending_lease(self):
        self.configure()
        self.fake.version = c.BOUNDED_VERSION
        self.fake.caps.extend(['swift_sim_lifetime_v1', 'swift_sim_duration_v1', 'swift_sim_idle_expiry_v1'])
        self.fake.duration = 3600
        self.fake.lifetime = 3550
        opened = self.run_control('open', '--app', APP)
        self.assertEqual(opened['runnerDurationMinutes'], 60)
        self.assertEqual(opened['runnerSecondsRemaining'], 3550)
        before_session = c.private_read(self.root / 'session.json')

        # Another app comes to front (e.g. sign-in or devicectl); open --session re-focuses without SESSION_BUSY.
        self.fake.front = 'com.apple.springboard'
        self.fake.calls = []
        original_call = self.fake.call
        def activate_restores(method, params=None, **kwargs):
            if method == 'activate_app' and params and params.get('bundle_id') == APP:
                self.fake.front = APP
            return original_call(method, params)
        with patch.object(self.fake, 'call', side_effect=activate_restores), patch.object(c, 'ACTIVATE_POLL_DELAY', 0):
            refocused = self.run_control('open', '--app', APP, '--session', opened['session'])
        self.assertEqual(refocused['outcome'], 'session-open')
        self.assertEqual(refocused['session'], opened['session'])
        self.assertEqual(refocused['app'], APP)
        self.assertEqual(refocused['runnerDurationMinutes'], 60)
        after_session = c.private_read(self.root / 'session.json')
        self.assertEqual(after_session['expiresAt'], before_session['expiresAt'])

        # Refocusing refuses different app, lease flags, wrong session, and locked screen.
        self.code('APPROVAL_REQUIRED', lambda: self.run_control('open', '--app', 'com.example.other', '--session', opened['session']))
        self.code('INVALID_OPTIONS', lambda: self.run_control('open', '--app', APP, '--session', opened['session'], '--minutes', '30'))
        self.code('SESSION_REQUIRED', lambda: self.run_control('open', '--app', APP, '--session', 'wrong-session'))
        self.fake.locked = True
        self.code('FOREGROUND_REQUIRED', lambda: self.run_control('open', '--app', APP, '--session', opened['session']))

if __name__ == '__main__': unittest.main()
