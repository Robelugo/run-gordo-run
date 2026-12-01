// Builds the Wear OS pulse sender (wear/) into wear/build/gordo-pulse.apk.
//
// The app uses only the Android platform itself (no libraries), so this needs
// nothing downloaded: just the Android SDK (a platform and build-tools) and a
// JDK 11 or newer, both of which come with Android Studio.
//
//   node scripts/build-wear.mjs            build
//   node scripts/build-wear.mjs --install  build, then install on the watch adb is connected to
//                                          (ANDROID_SERIAL picks one when several devices are connected)

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const app = join(root, 'wear');
const out = join(app, 'build');
const exe = process.platform === 'win32' ? '.exe' : '';

const sdk = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk'), join(homedir(), 'Library', 'Android', 'sdk'), join(homedir(), 'Android', 'Sdk')].find((p) => p && existsSync(p));
if (!sdk) throw new Error('Android SDK not found. Install Android Studio or set ANDROID_HOME.');

/** Newest sub-folder of an SDK folder, e.g. the latest build-tools. */
function newest(folder) {
  const names = readdirSync(join(sdk, folder)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!names.length) throw new Error(`Nothing installed under ${join(sdk, folder)}`);
  return join(sdk, folder, names.at(-1));
}
const tools = newest('build-tools');
const androidJar = join(newest('platforms'), 'android.jar');

const jdk = [process.env.JAVA_HOME, 'C:/Program Files/Android/Android Studio/jbr', '/Applications/Android Studio.app/Contents/jbr/Contents/Home', '/opt/android-studio/jbr'].find((p) => p && existsSync(join(p, 'bin', `javac${exe}`)));
if (!jdk) throw new Error('No JDK found. Install Android Studio or set JAVA_HOME to a JDK 11 or newer.');
const java = (name) => join(jdk, 'bin', name + exe);

function run(file, args, options = {}) {
  try {
    return execFileSync(file, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', ...options });
  } catch (err) {
    throw new Error(`${file} failed:\n${err.stdout ?? ''}${err.stderr ?? ''}`);
  }
}

function files(folder, ending) {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    return statSync(path).isDirectory() ? files(path, ending) : name.endsWith(ending) ? [path] : [];
  });
}

rmSync(out, { recursive: true, force: true });
for (const dir of ['res', 'gen', 'classes']) mkdirSync(join(out, dir), { recursive: true });

// 1. Resources and manifest.
run(join(tools, `aapt2${exe}`), ['compile', '--dir', join(app, 'res'), '-o', join(out, 'res', 'res.zip')]);
const unsigned = join(out, 'unsigned.apk');
run(join(tools, `aapt2${exe}`), [
  'link', '-o', unsigned, '-I', androidJar, '--manifest', join(app, 'AndroidManifest.xml'), '--java', join(out, 'gen'),
  '--min-sdk-version', '33', '--target-sdk-version', '34', '--version-code', '1', '--version-name', '1.0',
  join(out, 'res', 'res.zip'),
]);

// 2. Java to class files, then to Android's dex format.
run(java('javac'), [
  '-source', '8', '-target', '8', '-Xlint:-options', '-bootclasspath', androidJar,
  '-classpath', join(tools, 'core-lambda-stubs.jar'), // lets javac compile lambdas against android.jar
  '-d', join(out, 'classes'),
  ...files(join(app, 'src'), '.java'), ...files(join(out, 'gen'), '.java'),
]);
run(java('java'), [
  '-cp', join(tools, 'lib', 'd8.jar'), 'com.android.tools.r8.D8', '--lib', androidJar, '--min-api', '33', '--output', out, // writes classes.dex
  ...files(join(out, 'classes'), '.class'),
]);

// 3. Package, align and sign with the usual Android debug key (created on first use).
run(join(tools, `aapt${exe}`), ['add', 'unsigned.apk', 'classes.dex'], { cwd: out }); // the name in the file must be exactly classes.dex
const keystore = join(homedir(), '.android', 'debug.keystore');
if (!existsSync(keystore)) {
  mkdirSync(dirname(keystore), { recursive: true });
  run(java('keytool'), ['-genkeypair', '-keystore', keystore, '-storepass', 'android', '-keypass', 'android', '-alias', 'androiddebugkey', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-dname', 'CN=Android Debug,O=Android,C=US']);
}
const aligned = join(out, 'aligned.apk');
run(join(tools, `zipalign${exe}`), ['-f', '-p', '4', unsigned, aligned]);
const apk = join(out, 'gordo-pulse.apk');
run(java('java'), ['-jar', join(tools, 'lib', 'apksigner.jar'), 'sign', '--ks', keystore, '--ks-pass', 'pass:android', '--key-pass', 'pass:android', '--out', apk, aligned]);
run(java('java'), ['-jar', join(tools, 'lib', 'apksigner.jar'), 'verify', apk]);
console.log(`built ${apk} (${Math.round(statSync(apk).size / 1024)} kB)`);

if (process.argv.includes('--install')) {
  console.log(run(join(sdk, 'platform-tools', `adb${exe}`), ['install', '-r', apk]).trim());
}
