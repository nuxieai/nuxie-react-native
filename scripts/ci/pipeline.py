#!/usr/bin/env python3
"""Render dormant legacy confidence or explicitly qualified SDK platform lanes."""
import copy
import json
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(Path(__file__).resolve().parent))
from cache_policy import cache_environment


def step(label, selected, commands, timeout=90):
    return {'label': label, 'key': selected, 'command': '\n'.join(['set -euo pipefail', 'source scripts/bazel/ci-cache.sh', *commands]) + '\n',
            'agents': {'queue': 'nuxie-pr', 'nuxie-platform': 'macos' if selected == 'ios' else 'linux'},
            'timeout_in_minutes': timeout, 'retry': {'automatic': [{'exit_status': -1, 'limit': 1}]}}


def pipeline(environment=None):
    environment = os.environ if environment is None else environment
    version = environment.get('NUXIE_CI_RUNNER_POLICY_VERSION', '1')
    split = environment.get('NUXIE_SDK_SPLIT_LANES', '0')
    topology = environment.get('NUXIE_CI_RUNNER_TOPOLOGY', 'final')
    if version not in ('', '1', '2') or split not in ('0', '1') or topology not in ('final', 'fallback'):
        raise ValueError('Unsupported runner policy, SDK split or topology setting')
    if split == '1' and (version != '2' or topology != 'final'):
        raise ValueError('SDK split requires installed policy v2 and final 14 GiB Linux topology')
    if version == '2' and topology == 'fallback':
        raise ValueError('SDK native confidence requires final topology; fallback may only compose a refusal')
    document = json.loads((ROOT / '.buildkite/lanes.json').read_text())
    if split == '1':
        document['steps'] = split_steps()
    if version == '2':
        for lane in document['steps']:
            apple = lane['agents'].get('nuxie-platform') == 'macos'
            lane['agents']['nuxie-resources'] = 'mac-64g-v2' if apple else 'linux-14g-v2'
            lane['concurrency'] = 1
            lane['concurrency_group'] = 'nuxie/physical/mac-m2' if apple else 'nuxie/physical/proxmox-heavy'
            lane['concurrency_method'] = 'eager'
            lane['env'] = {'NUXIE_CI_RUNNER_POLICY_VERSION': '2',
                           'NUXIE_CI_RUNNER_PROFILE': 'macos-apple' if apple else 'linux-portable' if lane.get('key') == 'portable' else 'linux-native',
                           'NUXIE_BAZEL_REMOTE_CACHE_MODE': 'off', 'NUXIE_BAZEL_REMOTE_CACHE_WRITER_JSON': '',
                           'NUXIE_BAZEL_REMOTE_CACHE_CREDENTIAL_FILE': '', 'NUXIE_BAZEL_REMOTE_CACHE_ELIGIBLE': '0',
                           'NUXIE_NATIVE_PREPARED_ONLY': '0', 'NUXIE_ANDROID_ARTIFACTS': '', 'NUXIE_IOS_ARTIFACTS': '',
                           'NUXIE_IOS_DEBUG_ARTIFACTS': '', 'NUXIE_IOS_RELEASE_ARTIFACTS': '',
                           'CMAKE_BUILD_PARALLEL_LEVEL': '1', 'GRADLE_OPTS': '-Dorg.gradle.daemon=false -Dorg.gradle.parallel=false -Dorg.gradle.workers.max=1 '
                                          '-Dorg.gradle.jvmargs="-Xmx1536m -XX:MaxMetaspaceSize=512m -XX:+UseParallelGC" '
                                          '-Dorg.gradle.project.kotlin.compiler.execution.strategy=in-process'}
            if not apple:
                lane['env']['MALLOC_ARENA_MAX'] = '2'
            for suffix in ('URL', 'DOMAIN', 'CA_FILE', 'TLS_PIN_FILE'):
                lane['env']['NUXIE_BAZEL_REMOTE_CACHE_' + suffix] = ''
            lane['env'].update(cache_environment(environment, lane['env']['NUXIE_CI_RUNNER_PROFILE']))
            lane['artifact_paths'] = list(dict.fromkeys([*lane.get('artifact_paths', []), 'output/pipeline/**/*', *native_artifacts()]))
            lane['command'] = lane['command'].replace('export NUXIE_BAZEL_JOBS=2\n', '').replace(
                'corepack pnpm --ignore-workspace run prepare:native\n',
                'python3 scripts/prepare-native.py --platform all\nexport NUXIE_NATIVE_PREPARED_ONLY=1\n')
    if split == '1':
        for lane in document['steps']:
            lane['command'] += 'python3 scripts/ci/record-lane.py --platform ' + lane['key'] + '\n'
    return copy.deepcopy(document)


def native_artifacts():
    return ['android/maven/**/*', '.native/artifacts/**/*', 'examples/*/android/app/build/reports/**/*']


def android_sdk_provision():
    return (
        'if ! python3 scripts/ci/toolchain.py --platform android >/dev/null 2>&1; then\n'
        '  sdkmanager="${ANDROID_HOME:-}/cmdline-tools/latest/bin/sdkmanager"\n'
        '  if [[ ! -x "$sdkmanager" ]]; then\n'
        '    sdkmanager=""\n'
        '    for candidate in "${ANDROID_HOME:-}"/cmdline-tools/*/bin/sdkmanager; do\n'
        '      if [[ -x "$candidate" ]]; then sdkmanager="$candidate"; break; fi\n'
        '    done\n'
        '    if [[ -z "$sdkmanager" ]] && command -v sdkmanager >/dev/null 2>&1; then\n'
        '      sdkmanager="$(command -v sdkmanager)"\n'
        '    fi\n'
        '  fi\n'
        '  if [[ -n "$sdkmanager" ]]; then\n'
        '    { yes || true; } | "$sdkmanager" --sdk_root="${ANDROID_HOME:-}" '
        '"platforms;android-36" "build-tools;36.0.0" "ndk;29.0.14206865" '
        '"platforms;android-37.0" "build-tools;37.0.0" "ndk;27.1.12297006" '
        '"cmake;3.22.1"\n'
        '  fi\n'
        'fi'
    )


def split_steps():
    common = ['corepack pnpm --ignore-workspace install --frozen-lockfile']
    hosts = ['(cd examples/bare && corepack pnpm --ignore-workspace install --frozen-lockfile)',
             '(cd examples/expo && corepack pnpm --ignore-workspace install --frozen-lockfile)']
    return [
        step(':react: Portable JS contracts', 'portable', ['python3 scripts/ci/toolchain.py --platform portable', *common,
             'corepack pnpm --ignore-workspace run build', hosts[0],
             'node scripts/check.mjs --platform portable'], 60),
        step(':android: Bridges, npm package, bare and Expo Android', 'android', [
             'export ANDROID_SDK_ROOT="$ANDROID_HOME"', 'export PATH="$JAVA_HOME/bin:$PATH"',
             android_sdk_provision(), 'python3 scripts/ci/toolchain.py --platform android', *common,
             # Publish the package output before installing file: consumers.
             'python3 scripts/prepare-native.py --platform android',
             'export NUXIE_NATIVE_PREPARED_ONLY=1',
             'corepack pnpm --ignore-workspace run build', *hosts, 'node scripts/check.mjs --platform android'], 90),
        step(':apple: Bridge, bare and Expo iOS', 'ios', ['export DEVELOPER_DIR="$HOME/Applications/Xcode-26.6.app/Contents/Developer"',
             'export PATH="/opt/homebrew/opt/ruby/bin:$PATH"', 'python3 scripts/ci/toolchain.py --platform ios',
             *common, 'python3 scripts/prepare-native.py --platform ios',
             'export NUXIE_NATIVE_PREPARED_ONLY=1',
             'corepack pnpm --ignore-workspace run build', *hosts, 'node scripts/check.mjs --platform ios'], 90),
    ]


if __name__ == '__main__':
    print(json.dumps(pipeline()))
