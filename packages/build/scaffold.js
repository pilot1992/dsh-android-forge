/**
 * The project templates the plugin can create from nothing.
 *
 * Two languages, three templates: the same screen is built with Gradle (Java),
 * with the no-Gradle pipeline in `quick.js` (Java), and with the no-Gradle
 * pipeline in Kotlin. They deliberately share their resource files and their
 * activity behaviour, because the point of having several is to compare them —
 * the same screen, different toolchain — and a screenshot of any of them proves
 * the APK really ran.
 *
 * The Kotlin variant exists to exercise `lib/build/kotlin.js`: the very first
 * build of that project downloads the compiler (~80 MB), so the README says so
 * instead of letting the first build look hung. The Kotlin activity is plain
 * `android.app.Activity` like the Java one, because neither quick template has
 * any dependency resolution at all (no AndroidX, no Compose).
 *
 * The only real differences between the Gradle and the quick manifests are the
 * manifest itself (the quick pipeline resolves `@style`, `@string` … against
 * `android.jar` directly and needs `package=` in the manifest; AGP 8 takes the
 * namespace from the build file instead) and the build scripts.
 *
 * The activity is a real, visible screen — a title, a body line, and a button
 * that changes the body text — so a screenshot is positive evidence that the
 * APK was installed and rendered, not just parsed.
 *
 * @module dsh-android-forge/lib/build/scaffold
 */

import { mkdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { clampInt } from 'dsh-android-forge/lib/util.js'

/** Where the quick pipeline looks for sources, relative to the project root. */
export const QUICK_SOURCE_DIRS = ['src', 'java']

/** Earliest SDK level the generated projects target. */
const MIN_SDK_FLOOR = 21

/** Highest SDK level worth generating before this plugin is updated. */
const SDK_CEILING = 40

/** Default compile/target level for a newly scaffolded project. */
const DEFAULT_TARGET_SDK = 35

/** Default minimum level for a newly scaffolded project. */
const DEFAULT_MIN_SDK = 24

/** Android application id: at least two dot-separated identifier segments. */
const PACKAGE_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/

/** Java class name (the activity is instantiated by name, so keep it simple). */
const CLASS_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/**
 * Validate and normalise an Android package name.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizePackageName(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') {
    throw new Error('缺少包名：请提供类似 com.example.demo 的应用包名。')
  }
  if (!PACKAGE_PATTERN.test(text)) {
    throw new Error(`包名不合法：${text}。需要至少两段、每段以字母开头，例如 com.example.demo。`)
  }
  return text
}

/**
 * Validate a Java class name used as the launcher activity.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeClassName(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return 'MainActivity'
  if (!CLASS_PATTERN.test(text)) {
    throw new Error(`Activity 类名不合法：${text}。只能用字母、数字、下划线和 $，且不能以数字开头。`)
  }
  return text
}

/** Escape text for use inside an XML attribute or element body. */
export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** Clamp a requested SDK level into a range the toolchain understands. */
function sdkLevel(value, fallback) {
  return clampInt(value, MIN_SDK_FLOOR, SDK_CEILING, fallback)
}

/** Default launcher label when the caller does not name the app. */
const DEFAULT_APP_NAME = '安卓工坊示例'

/** Play Store's upper bound for versionCode. */
const MAX_VERSION_CODE = 2_100_000_000

/** Normalise a versionCode: positive integer, default 1. */
function buildVersionCode(value) {
  return clampInt(value, 1, MAX_VERSION_CODE, 1)
}

/** Normalise a versionName: short, printable, default "1.0". */
function buildVersionName(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return '1.0'
  return text.replace(/[^\w.\-+ ]/g, '').slice(0, 40) || '1.0'
}

// ---------------------------------------------------------------------------
// Shared bodies (identical in both templates)
// ---------------------------------------------------------------------------

/**
 * The main screen: a centred title, a body line, and a button.
 * Resource ids are prefixed so they cannot collide with framework ids.
 */
function layoutXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- 一个最小但真实的界面：标题 + 说明 + 会改字的按钮，用截图就能证明 App 跑起来了。 -->
<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"
    android:layout_width="match_parent"
    android:layout_height="match_parent"
    android:fitsSystemWindows="true"
    android:orientation="vertical"
    android:gravity="center"
    android:padding="24dp">

    <TextView
        android:id="@+id/hello_title"
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:text="@string/hello_title"
        android:textColor="#FF10131A"
        android:textSize="24sp"
        android:textStyle="bold" />

    <TextView
        android:id="@+id/hello_body"
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:layout_marginTop="12dp"
        android:gravity="center"
        android:text="@string/hello_body"
        android:textColor="#FF5A6272"
        android:textSize="14sp" />

    <Button
        android:id="@+id/tap_button"
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:layout_marginTop="28dp"
        android:text="@string/tap_me" />
</LinearLayout>
`
}

/** Strings; the body text is what the button replaces, so it must be plain. */
function stringsXml(appName, bodyText = '这个 APK 由 aapt2 + javac + d8 直接编译，没有用 Gradle。') {
  return `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">${escapeXml(appName)}</string>
    <string name="hello_title">你好，安卓工坊</string>
    <string name="hello_body">${bodyText}</string>
    <string name="tap_me">点我一下</string>
    <string name="tapped_prefix">按钮点击次数：</string>
</resources>
`
}

/** App theme: a Material light base plus a few colours so the screen is not white. */
function themesXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <style name="AppTheme" parent="@android:style/Theme.Material.Light.NoActionBar">
        <item name="android:colorPrimary">#FF2F6BFF</item>
        <item name="android:colorAccent">#FFFF6B3D</item>
        <item name="android:statusBarColor">#FF1B3FBF</item>
        <item name="android:navigationBarColor">#FF10131A</item>
        <item name="android:windowBackground">#FFF6F7FB</item>
    </style>
</resources>
`
}

/**
 * Launcher icon as a vector drawable.
 *
 * A vector is used instead of a PNG because the plugin then needs no binary
 * assets: both the quick pipeline (aapt2) and AGP compile `<vector>` XML. Only
 * straight-line path data is used, so no SVG arc/curve parsing is involved.
 */
function iconXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="48dp"
    android:height="48dp"
    android:viewportWidth="48"
    android:viewportHeight="48">
    <path
        android:fillColor="#FF2F6BFF"
        android:pathData="M0,0h48v48h-48z" />
    <path
        android:fillColor="#FFFFFFFF"
        android:pathData="M18,13l16,11l-16,11z" />
</vector>
`
}

/**
 * The activity. Plain `android.app.Activity` — no AndroidX, because neither
 * template pulls in libraries, and the quick pipeline has no dependency
 * resolution at all.
 */
function mainActivityJava(pkg, activity) {
  return `package ${pkg};

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;

/**
 * 最小可运行界面：标题、说明文字、一个点了就改字的按钮。
 *
 * 不用 AndroidX（两个模板都没有依赖解析），所以直接继承 android.app.Activity。
 */
public class ${activity} extends Activity {

    private int taps = 0;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        final TextView body = (TextView) findViewById(R.id.hello_body);
        Button button = (Button) findViewById(R.id.tap_button);
        button.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View view) {
                taps += 1;
                body.setText(getString(R.string.tapped_prefix) + taps);
            }
        });
    }
}
`
}

// ---------------------------------------------------------------------------
// Quick project (no Gradle)
// ---------------------------------------------------------------------------

/**
 * The Kotlin version of {@link mainActivityJava}: same screen, same behaviour,
 * plain `android.app.Activity`.
 *
 * `findViewById<T>` is the generic accessor (erased to the same method as the
 * pre-26 signature, so it works on minSdk 24), and the click listener is a SAM
 * conversion — no lambda class beyond what d8 already desugars.
 */
function mainActivityKotlin(pkg, activity) {
  return `package ${pkg}

import android.app.Activity
import android.os.Bundle
import android.widget.Button
import android.widget.TextView

/**
 * 最小可运行界面：标题、说明文字、一个点了就改字的按钮。
 *
 * 不用 AndroidX（quick 构建没有依赖解析），所以直接继承 android.app.Activity。
 */
class ${activity} : Activity() {

    private var taps = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        val body = findViewById<TextView>(R.id.hello_body)
        val button = findViewById<Button>(R.id.tap_button)
        button.setOnClickListener {
            taps += 1
            body.text = getString(R.string.tapped_prefix) + taps
        }
    }
}
`
}

/**
 * Manifest for the quick pipeline.
 *
 * `package=` must live in the manifest: aapt2 uses it to generate `R.java`, and
 * the pipeline has no other place to declare a namespace.
 */
function quickManifest(input) {
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="${input.packageName}"
    android:versionCode="${input.versionCode}"
    android:versionName="${input.versionName}">

    <uses-sdk android:minSdkVersion="${input.minSdk}" android:targetSdkVersion="${input.targetSdk}" />

    <application
        android:allowBackup="false"
        android:icon="@drawable/ic_launcher"
        android:label="@string/app_name"
        android:supportsRtl="true"
        android:theme="@style/AppTheme">

        <activity
            android:name=".${input.activity}"
            android:exported="true"
            android:label="@string/app_name">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`
}

/**
 * Compute the quick project's file set without touching the disk.
 *
 * `template: 'kotlin'` swaps the activity source (and the README + one string)
 * for a Kotlin equivalent; everything else is shared, so the Java file set is
 * byte-identical to what this function produced before Kotlin existed.
 *
 * Kept pure so the test can assert on file contents; {@link createScaffold}
 * only adds the writing.
 *
 * @param {{
 *   packageName?: string, appName?: string, activity?: string,
 *   minSdk?: number, targetSdk?: number, template?: 'quick'|'kotlin',
 * }} input
 * @returns {Array<{ path: string, data: string }>} Paths relative to the project root.
 */
export function quickProjectFiles(input = {}) {
  const packageName = normalizePackageName(input.packageName)
  const activity = normalizeClassName(input.activity)
  const appName = typeof input.appName === 'string' && input.appName.trim() !== ''
    ? input.appName.trim()
    : DEFAULT_APP_NAME
  const minSdk = sdkLevel(input.minSdk, DEFAULT_MIN_SDK)
  const targetSdk = sdkLevel(input.targetSdk, DEFAULT_TARGET_SDK)
  const versionCode = buildVersionCode(input.versionCode)
  const versionName = buildVersionName(input.versionName)
  const packagePath = packageName.split('.').join('/')
  const kotlin = String(input?.template ?? '').toLowerCase() === 'kotlin'
  return [
    {
      path: 'AndroidManifest.xml',
      data: quickManifest({ packageName, activity, minSdk, targetSdk, versionCode, versionName }),
    },
    {
      path: 'res/values/strings.xml',
      data: stringsXml(appName, kotlin
        ? '这个 APK 由 aapt2 + javac + kotlinc + d8 直接编译，没有用 Gradle。'
        : undefined),
    },
    { path: 'res/values/themes.xml', data: themesXml() },
    { path: 'res/layout/activity_main.xml', data: layoutXml() },
    { path: 'res/drawable/ic_launcher.xml', data: iconXml() },
    kotlin
      ? { path: `src/${packagePath}/${activity}.kt`, data: mainActivityKotlin(packageName, activity) }
      : { path: `src/${packagePath}/${activity}.java`, data: mainActivityJava(packageName, activity) },
    {
      path: 'README.md',
      data: kotlin
        ? quickKotlinReadme({ packageName, activity })
        : quickReadme({ packageName, activity }),
    },
  ]
}

/**
 * Compute the Kotlin quick project's file set (a thin alias so callers do not
 * have to remember the template flag).
 * @param {{ packageName?: string, appName?: string, activity?: string, minSdk?: number, targetSdk?: number }} input
 * @returns {Array<{ path: string, data: string }>}
 */
export function kotlinProjectFiles(input = {}) {
  return quickProjectFiles({ ...input, template: 'kotlin' })
}

/** A one-page note so a human opening the folder knows how to build it. */
function quickReadme(input) {
  return `# ${input.packageName}（quick 工程）

这个目录是一个**不用 Gradle** 的 Android 工程，用安卓工坊的 \`android_build\`（mode=quick）直接编译：

    aapt2 compile + link -> javac -> d8 -> 打包 -> zipalign -> apksigner

目录约定：

- \`AndroidManifest.xml\`：包名写在这里（aapt2 用它生成 R.java）。
- \`res/\`：资源；\`values/strings.xml\`、\`values/themes.xml\`、\`layout/activity_main.xml\`。
- \`src/**/*.java\`（也接受 \`java/**/*.java\`）：Java 源码，入口是 \`${input.activity}\`。

构建产物在 \`build/\` 下：\`base.apk\`（未加 dex）、\`unaligned.apk\`、\`aligned.apk\`、\`out.apk\`（签名后可安装）。
`
}

/** The Kotlin flavour's note: same pipeline plus one extra compiler. */
function quickKotlinReadme(input) {
  return `# ${input.packageName}（quick 工程，Kotlin）

这个目录是一个**不用 Gradle** 的 Android 工程，用安卓工坊的 \`android_build\`（mode=quick）直接编译：

    aapt2 compile + link -> javac(R.java) -> kotlinc -> d8 -> 打包 -> zipalign -> apksigner

**第一次构建会下载 Kotlin 编译器**（\`kotlin-compiler-<版本>.zip\`，约 80 MB），解压到工具链目录后复用；之后每个 Kotlin 工程都只用几秒钟编译。

目录约定：

- \`AndroidManifest.xml\`：包名写在这里（aapt2 用它生成 R.java）。
- \`res/\`：资源；\`values/strings.xml\`、\`values/themes.xml\`、\`layout/activity_main.xml\`。
- \`src/**/*.kt\`（也接受 \`java/**/*.kt\`）：Kotlin 源码，入口是 \`${input.activity}\`。
- 也可以同时放 \`.java\`：quick 构建先编译 Java 和 R.java，再编译 Kotlin，最后再来一遍 javac，让 Java 也能引用 Kotlin 类。

构建产物在 \`build/\` 下：\`base.apk\`（未加 dex）、\`unaligned.apk\`、\`aligned.apk\`、\`out.apk\`（签名后可安装）。
`
}

// ---------------------------------------------------------------------------
// Gradle project
// ---------------------------------------------------------------------------

/** Manifest for the AGP template: namespace comes from the build file, not here. */
function gradleManifest(input) {
  return `<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android">

    <application
        android:allowBackup="false"
        android:icon="@drawable/ic_launcher"
        android:label="@string/app_name"
        android:supportsRtl="true"
        android:theme="@style/AppTheme">

        <activity
            android:name=".${input.activity}"
            android:exported="true"
            android:label="@string/app_name">
            <intent-filter>
                <action android:name="android.intent.action.MAIN" />
                <category android:name="android.intent.category.LAUNCHER" />
            </intent-filter>
        </activity>
    </application>
</manifest>
`
}

/**
 * Compute the Gradle project's file set without touching the disk.
 *
 * @param {{
 *   packageName?: string, appName?: string, activity?: string,
 *   minSdk?: number, targetSdk?: number, compileSdk?: number,
 *   agpVersion?: string, gradleVersion?: string,
 * }} input
 * @returns {Array<{ path: string, data: string }>}
 */
export function gradleProjectFiles(input = {}) {
  const packageName = normalizePackageName(input.packageName)
  const activity = normalizeClassName(input.activity)
  const appName = typeof input.appName === 'string' && input.appName.trim() !== ''
    ? input.appName.trim()
    : DEFAULT_APP_NAME
  const minSdk = sdkLevel(input.minSdk, DEFAULT_MIN_SDK)
  const targetSdk = sdkLevel(input.targetSdk, DEFAULT_TARGET_SDK)
  const compileSdk = sdkLevel(input.compileSdk, targetSdk)
  const versionCode = buildVersionCode(input.versionCode)
  const versionName = buildVersionName(input.versionName)
  const agpVersion = typeof input.agpVersion === 'string' && input.agpVersion.trim() !== ''
    ? input.agpVersion.trim()
    : '8.10.1'
  const gradleVersion = typeof input.gradleVersion === 'string' && input.gradleVersion.trim() !== ''
    ? input.gradleVersion.trim()
    : '8.11.1'
  const packagePath = packageName.split('.').join('/')
  const projectName = packageName.split('.').pop()

  return [
    {
      path: 'settings.gradle.kts',
      data: `// Gradle 工程的入口：仓库声明放在这里，AGP 才能从 google() 解析。
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "${projectName}"
include(":app")
`,
    },
    {
      path: 'build.gradle.kts',
      data: `// 根工程只声明插件版本，不应用（apply false），由 :app 真正应用。
plugins {
    id("com.android.application") version "${agpVersion}" apply false
}
`,
    },
    {
      path: 'gradle.properties',
      data: `# JVM 参数与 AGP 开关；UTF-8 让中文资源在中文 Windows 上不乱码。
org.gradle.jvmargs=-Xmx2048m -Dfile.encoding=UTF-8
org.gradle.parallel=true
org.gradle.caching=true
android.useAndroidX=true
android.nonTransitiveRClass=true
`,
    },
    {
      path: 'app/build.gradle.kts',
      data: `// AGP 8：namespace 写在这里，manifest 里不能再写 package。
plugins {
    id("com.android.application")
}

android {
    namespace = "${packageName}"
    compileSdk = ${compileSdk}

    defaultConfig {
        applicationId = "${packageName}"
        minSdk = ${minSdk}
        targetSdk = ${targetSdk}
        versionCode = ${versionCode}
        versionName = "${versionName}"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}
`,
    },
    {
      path: 'app/proguard-rules.pro',
      data: `# release 关闭了混淆（isMinifyEnabled = false），这里留空即可。
`,
    },
    { path: 'app/src/main/AndroidManifest.xml', data: gradleManifest({ activity }) },
    { path: 'app/src/main/res/values/strings.xml', data: stringsXml(appName) },
    { path: 'app/src/main/res/values/themes.xml', data: themesXml() },
    { path: 'app/src/main/res/layout/activity_main.xml', data: layoutXml() },
    { path: 'app/src/main/res/drawable/ic_launcher.xml', data: iconXml() },
    {
      path: `app/src/main/java/${packagePath}/${activity}.java`,
      data: mainActivityJava(packageName, activity),
    },
    {
      path: 'README.md',
      data: `# ${packageName}（Gradle 工程）

Java + AGP ${agpVersion} + Gradle ${gradleVersion}，没有 Kotlin。

**这个工程没有 gradle wrapper**（不生成二进制 jar 和 gradlew 脚本）。构建前二选一：

1. 机器上已经有 Gradle：\`gradle :app:assembleDebug\`（或在安卓工坊里跑 \`android_build\` mode=gradle）。
2. 在工程里执行一次 \`gradle wrapper\`（需要机器上已有 Gradle），之后就能用 \`gradlew.bat\`。

产物：\`app/build/outputs/apk/debug/app-debug.apk\`。
`,
    },
  ]
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Write a computed file set below `dir`, creating parent directories.
 * @param {string} dir Absolute project root.
 * @param {ReadonlyArray<{ path: string, data: string }>} files
 * @returns {Promise<string[]>} Absolute paths written, in template order.
 */
async function writeFiles(dir, files) {
  const written = []
  for (const file of files) {
    const target = path.join(dir, ...file.path.split('/'))
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, file.data, 'utf8')
    written.push(target)
  }
  return written
}

/**
 * Refuse to scribble over an existing project unless the caller insists.
 * @param {string} dir
 * @param {{ force?: boolean }} options
 */
async function guardExisting(dir, options) {
  if (options.force === true) return
  const manifest = path.join(dir, 'AndroidManifest.xml')
  const appManifest = path.join(dir, 'app', 'src', 'main', 'AndroidManifest.xml')
  for (const candidate of [manifest, appManifest]) {
    try {
      const info = await stat(candidate)
      if (info.isFile()) {
        throw new Error(`目录里已经有一个 Android 工程（${candidate}）。换一个空目录，或传 force=true 覆盖模板文件。`)
      }
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'ENOENT') throw error
    }
  }
}

/**
 * Create the scaffold writer.
 *
 * @param {{ logger?: { debug?: (message: string) => void, warn?: (message: string) => void } }} [options]
 */
export function createScaffold(options = {}) {
  const logger = options.logger ?? {}

  /**
   * Write one quick-pipeline project. Shared by `createQuick` and `createKotlin`
   * so the Java and Kotlin templates cannot drift apart in how they are written.
   *
   * @param {any} input
   * @param {'quick'|'kotlin'} template
   * @returns {Promise<{ ok: boolean, dir: string, template: string, files: string[], packageName: string, note: string }>}
   */
  async function writeQuickProject(input, template) {
    const dir = path.resolve(String(input?.dir ?? ''))
    if (dir === '') throw new Error('缺少目标目录：请提供要生成工程的目录。')
    await guardExisting(dir, { force: input?.force === true })
    const files = quickProjectFiles({ ...input, template })
    const written = await writeFiles(dir, files)
    logger.debug?.(`android-forge: scaffolded ${template} quick project at ${dir} (${written.length} files)`)
    return {
      ok: true,
      dir,
      template,
      files: written,
      packageName: normalizePackageName(input?.packageName),
      note: template === 'kotlin'
        ? '这是不用 Gradle 的 Kotlin 工程：直接跑 android_build（mode=quick）即可。第一次构建会下载 Kotlin 编译器（约 80 MB），之后复用。'
        : '这是不用 Gradle 的工程：直接跑 android_build（mode=quick）即可，编译只需要 JDK 和 build-tools。',
    }
  }

  return {
    /**
     * Write a no-Gradle (`quick.js`) project. Pass `template: 'kotlin'` for the
     * Kotlin flavour (same as {@link createScaffold} `createKotlin`).
     *
     * @param {{
     *   dir: string, packageName: string, appName?: string, activity?: string,
     *   minSdk?: number, targetSdk?: number, force?: boolean, template?: 'quick'|'kotlin',
     * }} input
     * @returns {Promise<{ ok: boolean, dir: string, files: string[], packageName: string, note: string }>}
     */
    async createQuick(input) {
      const template = String(input?.template ?? '').toLowerCase() === 'kotlin' ? 'kotlin' : 'quick'
      return await writeQuickProject(input, template)
    },

    /**
     * Write a no-Gradle Kotlin project: the same screen as the Java template,
     * compiled with `kotlinc` on the first build (which downloads the compiler).
     *
     * @param {{
     *   dir: string, packageName: string, appName?: string, activity?: string,
     *   minSdk?: number, targetSdk?: number, force?: boolean,
     * }} input
     * @returns {Promise<{ ok: boolean, dir: string, files: string[], packageName: string, note: string }>}
     */
    async createKotlin(input) {
      return await writeQuickProject(input, 'kotlin')
    },

    /**
     * Write a Gradle (AGP) project. No wrapper is generated.
     *
     * @param {{
     *   dir: string, packageName: string, appName?: string, activity?: string,
     *   minSdk?: number, targetSdk?: number, compileSdk?: number,
     *   agpVersion?: string, gradleVersion?: string, force?: boolean,
     * }} input
     * @returns {Promise<{ ok: boolean, dir: string, files: string[], packageName: string, note: string }>}
     */
    async createGradle(input) {
      const dir = path.resolve(String(input?.dir ?? ''))
      if (dir === '') throw new Error('缺少目标目录：请提供要生成工程的目录。')
      await guardExisting(dir, { force: input?.force === true })
      const files = gradleProjectFiles(input)
      const written = await writeFiles(dir, files)
      logger.debug?.(`android-forge: scaffolded gradle project at ${dir} (${written.length} files)`)
      return {
        ok: true,
        dir,
        files: written,
        packageName: normalizePackageName(input?.packageName),
        note: '工程里没有 gradle wrapper：机器上要先有 Gradle（或自己在工程里执行 gradle wrapper 生成），否则构建会失败。',
      }
    },

    /** Exposed for tests and for the browser page's file preview. */
    quickProjectFiles,
    kotlinProjectFiles,
    gradleProjectFiles,
  }
}


