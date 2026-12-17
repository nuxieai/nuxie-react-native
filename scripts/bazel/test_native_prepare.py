"""The preparation boundary preserves source edits and source-addressed products."""
import json
import hashlib
import os
import platform
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from native_prepare import checkout, prepare


class NativePreparationTests(unittest.TestCase):
    def setUp(self):
        environment = patch.dict(os.environ, {'NUXIE_CI_RUNNER_POLICY_VERSION': '1', 'NUXIE_NATIVE_PREPARED_ONLY': '0', 'NUXIE_ANDROID_ARTIFACTS': '', 'NUXIE_IOS_ARTIFACTS': '',
                                              'NUXIE_IOS_DEBUG_ARTIFACTS': '', 'NUXIE_IOS_RELEASE_ARTIFACTS': ''})
        environment.start()
        self.addCleanup(environment.stop)
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve() / 'downstream'
        self.root.mkdir()
        self.upstream = Path(self.temporary.name) / 'upstream'
        self.upstream.mkdir()
        self.git('init', '-q', cwd=self.upstream)
        producer = self.upstream / 'scripts/bazel/sdk.py'
        producer.parent.mkdir(parents=True)
        producer.write_text('''import json
import hashlib
import os
import platform
from pathlib import Path
import sys
args = sys.argv[1:]
out = Path(args[args.index('--output') + 1])
out.mkdir(parents=True, exist_ok=True)
(out / 'invocation.json').write_text(json.dumps({
    'args': args,
    'runtime_use_local': os.environ.get('NUX_RUNTIME_USE_LOCAL'),
    'machine_use_local': os.environ.get('NUX_MACHINE_USE_LOCAL'),
    'pool_nested': os.environ.get('_NUXIE_POOL_NESTED'),
}))
import subprocess
revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip()
sdk = 'ios' if '--configuration' in args else 'android'
artifact = out / 'product.a'
artifact.write_bytes(b'synthetic prepared product')
receipt = {'schemaVersion': 1, 'sdk': sdk, 'sourceRevision': revision, 'sourceDirty': False,
           'artifacts': [{'path': artifact.name, 'size': artifact.stat().st_size,
                          'sha256': hashlib.sha256(artifact.read_bytes()).hexdigest()}]}
if sdk == 'ios':
    receipt['products'] = [{'platform': 'ios-simulator', 'configuration': args[args.index('--configuration') + 1],
                            'architectures': [args[args.index('--architecture') + 1]]}]
(out / 'sdk-artifacts.json').write_text(json.dumps(receipt))
''')
        (self.upstream / 'SDK.txt').write_text('original SDK source\n')
        self.git('add', '.', cwd=self.upstream)
        self.git('-c', 'user.name=Native test', '-c', 'user.email=test@nuxie.test', 'commit', '-qm', 'fixture', cwd=self.upstream)
        self.revision = self.git('rev-parse', 'HEAD', cwd=self.upstream).strip()
        self.pin = {'repository': str(self.upstream), 'revision': self.revision}
        (self.root / 'NATIVE-PINS.json').write_text(json.dumps({'android': self.pin}))

    def git(self, *arguments, cwd):
        return subprocess.check_output(['git', *arguments], cwd=cwd, text=True, stderr=subprocess.DEVNULL)

    def test_clean_source_and_maven_products_belong_to_downstream(self):
        with patch.dict(os.environ, {'NUX_RUNTIME_USE_LOCAL': '1', 'NUX_MACHINE_USE_LOCAL': '1'}):
            prepare(self.root, ['android'])
        source = self.root / '.native/android'
        self.assertEqual(self.git('rev-parse', 'HEAD', cwd=source).strip(), self.revision)
        output = self.root / '.native/artifacts/android'
        invocation = json.loads((output / 'invocation.json').read_text())
        args = invocation['args']
        self.assertIn('0.2.0-' + self.revision, args)
        self.assertIn(str(output), args)
        self.assertEqual(invocation['runtime_use_local'], '0')
        self.assertEqual(invocation['machine_use_local'], '0')
        self.assertFalse((self.upstream / '.native').exists())

    def test_v2_policy_prepares_pinned_clean_checkout_without_qualification_file(self):
        with patch.dict(os.environ, {'NUXIE_CI_RUNNER_POLICY_VERSION': '2', 'NUX_RUNTIME_USE_LOCAL': '1', 'NUX_MACHINE_USE_LOCAL': '1'}):
            result = prepare(self.root, ['android'])
        source = self.root / '.native/android'
        self.assertEqual(self.git('rev-parse', 'HEAD', cwd=source).strip(), self.revision)
        self.assertTrue(result['android'].is_file())
        invocation = json.loads((self.root / '.native/artifacts/android/invocation.json').read_text())
        self.assertEqual(invocation['runtime_use_local'], '0')
        self.assertEqual(invocation['machine_use_local'], '0')
        self.assertEqual(invocation['pool_nested'], '1')
        self.assertFalse((source / 'scripts/bazel/__pycache__').exists())

    def test_local_execution_prevents_nested_pool_redispatch_in_pinned_producer(self):
        output = self.root / '.native/artifacts/android/invocation.json'
        for variable, value in (('NUXIE_EXECUTION', 'local'), ('NUXIE_HOMELAB', '0')):
            with self.subTest(variable=variable):
                output.unlink(missing_ok=True)
                with patch.dict(os.environ, {variable: value}):
                    prepare(self.root, ['android'])
                invocation = json.loads(output.read_text())
                self.assertEqual(invocation['pool_nested'], '1')

    def test_modified_native_source_is_preserved(self):
        (self.root / '.native').mkdir()
        source, _ = checkout(self.root, 'android', self.pin)
        owned = source / 'SDK.txt'
        owned.write_text('user edit\n')
        with self.assertRaisesRegex(ValueError, 'Preserving modified'):
            checkout(self.root, 'android', self.pin)
        self.assertEqual(owned.read_text(), 'user edit\n')
        self.assertEqual(self.git('rev-parse', 'HEAD', cwd=source).strip(), self.revision)

    def test_maven_publication_override_is_checkout_specific(self):
        output = self.root / 'android/maven'
        prepare(self.root, ['android'], android_output=output)
        self.assertTrue((output / 'invocation.json').is_file())
        self.assertFalse((self.root / '.native/artifacts/android').exists())

    def test_supplied_products_are_verified_without_cloning(self):
        product = Path(self.temporary.name) / 'prepared'
        product.mkdir()
        artifact = product / 'sdk.aar'
        artifact.write_bytes(b'prepared SDK')
        receipt = product / 'sdk-artifacts.json'
        receipt.write_text(json.dumps({'schemaVersion': 1, 'sdk': 'android',
            'sourceRevision': self.revision, 'sourceDirty': False,
            'artifacts': [{'path': 'sdk.aar', 'size': artifact.stat().st_size,
                           'sha256': hashlib.sha256(artifact.read_bytes()).hexdigest()}]}))
        with patch.dict(os.environ, {'NUXIE_ANDROID_ARTIFACTS': str(product)}):
            result = prepare(self.root, ['android'])
            self.assertEqual(result['android'], receipt)
            self.assertFalse((self.root / '.native/android').exists())
            artifact.write_bytes(b'altered SDK')
            with self.assertRaisesRegex(ValueError, 'changed'):
                prepare(self.root, ['android'])

    def test_relative_product_override_is_rejected(self):
        with patch.dict(os.environ, {'NUXIE_ANDROID_ARTIFACTS': 'relative/products'}):
            with self.assertRaisesRegex(ValueError, 'absolute'):
                prepare(self.root, ['android'])

    def test_supplied_android_products_publish_into_each_private_package(self):
        product = Path(self.temporary.name) / 'prepared'
        product.mkdir()
        artifact = product / 'sdk.aar'
        content = b'prepared SDK for npm consumers'
        artifact.write_bytes(content)
        manifest = product / 'sdk-artifacts.json'
        original = json.dumps({'schemaVersion': 1, 'sdk': 'android',
            'sourceRevision': self.revision, 'sourceDirty': False,
            'artifacts': [{'path': 'sdk.aar', 'size': len(content),
                           'sha256': hashlib.sha256(content).hexdigest()}]}).encode()
        manifest.write_bytes(original)
        artifact.chmod(0o444)
        for name in ('first', 'second', 'first'):
            output = self.root / name / 'android/maven'
            with patch.dict(os.environ, {'NUXIE_ANDROID_ARTIFACTS': str(product)}):
                result = prepare(self.root, ['android'], android_output=output)
            self.assertEqual(result['android'], output / 'sdk-artifacts.json')
            self.assertEqual((output / 'sdk.aar').read_bytes(), content)
            self.assertEqual((output / 'sdk-artifacts.json').read_bytes(), original)
            self.assertEqual((output / 'sdk.aar').stat().st_mode & 0o777, 0o644)
        (self.root / 'second/android/maven/sdk.aar').write_bytes(b'private second output')
        self.assertEqual((self.root / 'first/android/maven/sdk.aar').read_bytes(), content)
        self.assertEqual(artifact.read_bytes(), content)
        self.assertEqual(artifact.stat().st_mode & 0o777, 0o444)
        self.assertFalse((self.root / '.native/android').exists())

        other = Path(self.temporary.name) / 'other-worktree'
        other.mkdir()
        (other / 'sdk.aar').write_bytes(b'other worktree output')
        link = self.root / 'linked-products'
        link.symlink_to(other, target_is_directory=True)
        for output in (other, link, self.root):
            with self.subTest(output=output):
                with patch.dict(os.environ, {'NUXIE_ANDROID_ARTIFACTS': str(product)}):
                    with self.assertRaisesRegex(ValueError, 'belong to this checkout'):
                        prepare(self.root, ['android'], android_output=output)
        self.assertEqual((other / 'sdk.aar').read_bytes(), b'other worktree output')
        self.assertTrue(link.is_symlink())

        retained = self.root / 'android/maven/retained-producer'
        retained.mkdir(parents=True)
        (retained / 'sdk.aar').write_bytes(content)
        (retained / 'sdk-artifacts.json').write_bytes(original)
        for output in (retained.parent, retained / 'nested-publication'):
            with self.subTest(overlapping=output):
                with patch.dict(os.environ, {'NUXIE_ANDROID_ARTIFACTS': str(retained)}):
                    with self.assertRaisesRegex(ValueError, 'overlap its supplied producer'):
                        prepare(self.root, ['android'], android_output=output)
                self.assertEqual((retained / 'sdk.aar').read_bytes(), content)
                self.assertEqual((retained / 'sdk-artifacts.json').read_bytes(), original)
        with patch.dict(os.environ, {'NUXIE_ANDROID_ARTIFACTS': str(retained)}):
            self.assertEqual(prepare(self.root, ['android'], android_output=retained),
                             {'android': retained / 'sdk-artifacts.json'})

    def test_supplied_android_publication_preserves_previous_product_on_copy_failure(self):
        product = Path(self.temporary.name) / 'prepared'
        product.mkdir()
        (product / 'sdk.aar').write_bytes(b'new SDK')
        manifest = product / 'sdk-artifacts.json'
        manifest.write_text(json.dumps({'schemaVersion': 1, 'sdk': 'android',
            'sourceRevision': self.revision, 'sourceDirty': False,
            'artifacts': [{'path': 'sdk.aar', 'size': 7,
                           'sha256': hashlib.sha256(b'new SDK').hexdigest()}]}))
        output = self.root / 'android/maven'
        output.mkdir(parents=True)
        (output / 'sdk.aar').write_bytes(b'previous SDK')
        with patch.dict(os.environ, {'NUXIE_ANDROID_ARTIFACTS': str(product)}):
            with patch('native_prepare.shutil.copy2', side_effect=OSError('copy failed')):
                with self.assertRaisesRegex(OSError, 'copy failed'):
                    prepare(self.root, ['android'], android_output=output)
        self.assertEqual((output / 'sdk.aar').read_bytes(), b'previous SDK')

    def test_prepared_only_requires_original_private_receipt_without_cloning(self):
        with patch.dict(os.environ, {'NUXIE_NATIVE_PREPARED_ONLY': '1'}):
            with self.assertRaises((ValueError, FileNotFoundError)):
                prepare(self.root, ['android'], android_output=self.root / 'android/maven')
        self.assertFalse((self.root / '.native/android').exists())
        # Populate the exact local product through its original verified override.
        product = self.root / 'android/maven'
        product.mkdir(parents=True)
        data = b'original selected native product'
        (product / 'sdk.aar').write_bytes(data)
        manifest = product / 'sdk-artifacts.json'
        receipt = {'schemaVersion': 1, 'sdk': 'android', 'sourceRevision': self.revision, 'sourceDirty': False,
                   'artifacts': [{'path': 'sdk.aar', 'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}]}
        manifest.write_text(json.dumps(receipt))
        with patch.dict(os.environ, {'NUXIE_NATIVE_PREPARED_ONLY': '1', 'NUXIE_ANDROID_ARTIFACTS': '/unselected/fallback'}):
            self.assertEqual(prepare(self.root, ['android'], android_output=product), {'android': manifest})
            (product / 'sdk.aar').write_bytes(b'changed selected native product')
            with self.assertRaisesRegex(ValueError, 'changed'):
                prepare(self.root, ['android'], android_output=product)
        self.assertFalse((self.root / '.native/android').exists())

    def ios_fixture(self, name, configuration, revision=None):
        products = self.root / name
        products.mkdir()
        manifest = products / 'sdk-artifacts.json'
        artifact = b'independent native fixture'
        (products / 'product.a').write_bytes(artifact)
        manifest.write_text(json.dumps({
            'schemaVersion': 1, 'sdk': 'ios', 'sourceRevision': revision or self.revision, 'sourceDirty': False,
            'products': [{'platform': 'ios-simulator', 'configuration': configuration, 'architectures': [platform.machine()]}],
            'artifacts': [{'path': 'product.a', 'size': len(artifact), 'sha256': hashlib.sha256(artifact).hexdigest()}],
        }))
        (self.root / 'NATIVE-PINS.json').write_text(json.dumps({'ios': self.pin}))
        return manifest

    def test_each_ios_configuration_selects_its_original_producer_receipt(self):
        debug = self.ios_fixture('debug', 'Debug')
        release = self.ios_fixture('release', 'Release')
        with patch.dict(os.environ, {'NUXIE_IOS_DEBUG_ARTIFACTS': str(debug.parent),
                                    'NUXIE_IOS_RELEASE_ARTIFACTS': str(release),
                                    'NUXIE_IOS_ARTIFACTS': str(self.root / 'unused-legacy-manifest')}):
            self.assertEqual(prepare(self.root, ['ios'], configuration='Debug'), {'ios': debug})
            self.assertEqual(prepare(self.root, ['ios'], configuration='Release'), {'ios': release})
        self.assertFalse((self.root / '.native/ios').exists())
        self.assertEqual(json.loads(debug.read_text())['products'][0]['configuration'], 'Debug')
        self.assertEqual(json.loads(release.read_text())['products'][0]['configuration'], 'Release')

    def test_legacy_ios_override_remains_the_fallback(self):
        for configuration in ('Debug', 'Release'):
            with self.subTest(configuration=configuration):
                manifest = self.ios_fixture('legacy-' + configuration, configuration)
                with patch.dict(os.environ, {'NUXIE_IOS_ARTIFACTS': str(manifest)}):
                    self.assertEqual(prepare(self.root, ['ios'], configuration=configuration), {'ios': manifest})
        self.assertFalse((self.root / '.native/ios').exists())

    def test_wrong_ios_configuration_does_not_fall_back(self):
        wrong = self.ios_fixture('wrong-configuration', 'Release')
        fallback = self.ios_fixture('fallback', 'Debug')
        with patch.dict(os.environ, {'NUXIE_IOS_DEBUG_ARTIFACTS': str(wrong), 'NUXIE_IOS_ARTIFACTS': str(fallback)}):
            with self.assertRaisesRegex(ValueError, 'requested Debug configuration'):
                prepare(self.root, ['ios'], configuration='Debug')
        self.assertFalse((self.root / '.native/ios').exists())

    def test_wrong_ios_platform_or_architecture_cannot_select_another_preparation(self):
        selected = self.ios_fixture('selected-slice', 'Debug')
        original = json.loads(selected.read_text())
        for change in [{'platform': 'ios-device'}, {'architectures': ['wrong-host']}]:
            value = dict(original, products=[dict(original['products'][0], **change)])
            selected.write_text(json.dumps(value))
            with self.subTest(change=change), patch.dict(os.environ, {'NUXIE_IOS_DEBUG_ARTIFACTS': str(selected)}):
                with self.assertRaisesRegex(ValueError, 'simulator platform and host architecture'):
                    prepare(self.root, ['ios'])
        self.assertFalse((self.root / '.native/ios').exists())

    def test_wrong_ios_revision_does_not_fall_back(self):
        wrong = self.ios_fixture('wrong-revision', 'Debug', '0' * 40)
        fallback = self.ios_fixture('fallback', 'Debug')
        with patch.dict(os.environ, {'NUXIE_IOS_DEBUG_ARTIFACTS': str(wrong), 'NUXIE_IOS_ARTIFACTS': str(fallback)}):
            with self.assertRaisesRegex(ValueError, 'NATIVE-PINS'):
                prepare(self.root, ['ios'], configuration='Debug')
        self.assertFalse((self.root / '.native/ios').exists())


if __name__ == '__main__':
    unittest.main()
