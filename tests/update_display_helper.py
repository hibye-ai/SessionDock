import unittest
import threading
from updater_helper import helper


class UpdateDisplayTests(unittest.TestCase):
    def test_native_error_display_preserves_known_status_without_external_details(self):
        show = helper.native_update_error_text
        self.assertIn('크기나 내용', show('Release ZIP copy size/SHA256 mismatch.'))
        self.assertIn('설치 계획이 확인한 내용', show('Release install plan SHA256 mismatch.'))
        self.assertIn('앱 파일', show('ASAR 헤더가 잘렸습니다.'))
        self.assertEqual(show(r'재시작 실패, 복구 완료. 백업 및 저널: C:\백업 및 저널'), r'재시작 실패, 복구 완료. 백업 및 복구 기록 위치: C:\백업 및 저널')
        fallback = '업데이트 작업을 완료하지 못했습니다. 파일과 설정을 확인한 뒤 다시 시도해 주세요.'
        self.assertEqual(show('Release install version mismatch.'), '업데이트 설치 버전이 일치하지 않습니다. 다시 확인해 주세요.')
        self.assertEqual(show(r'외부 오류 C:\private\token'), fallback)
        self.assertIn('경로와 권한', show(r'[WinError 5] C:\private\token'))
        self.assertIn('다른 앱에서 사용 중', show(r'[WinError 32] C:\private\token'))
        self.assertIn('디스크 공간이 부족', show(r'[WinError 112] C:\private\token'))
        self.assertEqual(show(r'복구 실패: 백업 보존 C:\backup\keep'), r'복구 실패: 백업 보존 C:\backup\keep')
        wrapped = show(r'[WinError 5] secret (백업 및 저널: C:\backup\keep)')
        self.assertIn(r'복구를 완료했습니다. 백업 및 복구 기록 위치: C:\backup\keep', wrapped)
        self.assertNotIn('secret', wrapped)
        started = show('앱은 시작했지만 결과 기록에 실패했습니다: secret\n백업: C:\\backup\\keep')
        self.assertEqual(started, '앱은 시작했지만 결과 기록에 실패했습니다.\n백업: C:\\backup\\keep')
        pending = r'미완료 업데이트가 있습니다. 앱을 종료한 뒤 update_helper.py recover로 명시 복구해 주세요. 기록: C:\backup\pending.json'
        self.assertEqual(show(pending), pending)
        self.assertEqual(show('준비된 파일이 변경되었습니다: resources/app.asar'), '준비된 파일이 변경되었습니다: resources/app.asar')
        self.assertEqual(show('준비된 파일이 변경되었습니다: secret\nother'), fallback)
        self.assertEqual(show(r'준비된 파일이 변경되었습니다: C:\private\token'), fallback)
        self.assertEqual(show(r'사전 검사: C:\private\token (읽기 전용, WinError 5)'), fallback)
        self.assertIn('파일 권한', show('사전 검사: resources/app.asar (읽기 전용, WinError 5)'))

    def test_native_progress_entry_masks_external_error(self):
        display = helper.NativeProgress.__new__(helper.NativeProgress)
        display.lock = threading.Lock()
        display.pending = None
        display.update('failed', r'[WinError 5] C:\private\token')
        self.assertEqual(display.pending, ('failed', '업데이트 파일에 접근할 수 없습니다. 경로와 권한을 확인해 주세요.', None))
        display.update('apply', 1, 3)
        self.assertEqual(display.pending, ('apply', 1, 3))


if __name__ == '__main__':
    unittest.main()
