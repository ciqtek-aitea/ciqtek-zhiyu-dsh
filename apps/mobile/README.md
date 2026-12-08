# DSH Bots（手机 App）

Bots 插件的手机客户端，Flutter 写的，iOS 和 Android 一套代码。它连的是你自己电脑上运行着的 DeepSeek Harness，
方案和分阶段见 [docs/plans/mobile-client.md](../docs/plans/mobile-client.md)。

面板上能做的事手机上都能做：聊天、待处理、看板和任务、团队和 bot 资料、应用、定时任务、记忆、用量、设置，加上锁屏通知。
iPhone 版在 App Store（[DSH Bots](https://apps.apple.com/app/id6843223617)），安卓版在[发布页](https://github.com/kadaliao/dsh-bots/releases)下载 APK（不上 Google Play 和国内商店）。

- 包名：iOS 和 Android 都是 `com.kadaliao.dshbots`，显示名「DSH Bots」。
- 最低系统：iOS 16、Android 8（API 26）。
- 界面中英双语，跟随系统语言（`lib/l10n/*.arb`，用词和面板一致）。

## 怎么连上电脑

电脑上的 Bots（0.24 起）在 `127.0.0.1:7878` 开一个手机端口，把端口和 token 写进 `~/.dsh/cache/bots/mobile.json`。App 有两种连法：

- **SSH**：App 登录电脑，先运行 `cat .dsh/cache/bots/mobile.json` 读出端口和 token（不行再用 SFTP 读），然后把请求经 SSH 转发到
  `127.0.0.1:<端口>`。推荐用 App 生成的密钥：App 给出一行带限制的 authorized_keys，这把密钥只能转发到手机端口、只能读这一个文件，
  拿到它也登录不了 shell。也可以用密码或导入自己的私钥，但那样就能做这个账户能做的任何事。
- **Tailscale 直连**：电脑在面板 设置 → 手机 里打开 Tailscale 直连后，在 100.x 地址上也监听手机端口。扫面板上的二维码配对，
  每台手机一个 token，可以在面板上单独撤销。

主机指纹第一次连接时记下，之后变了会拦住。私钥、密码和 token 只存在 Keychain / Keystore 里。

## 通知

电脑上的 Bots 在有人要你回答、审批，任务失败或卡住，或者 bot 回复你的时候推送通知（你正在电脑前时不推）。
内容在电脑上用这台手机给的密钥加密（Web Push，RFC 8291），经推送中转（`relay/`，现在部署在 `dshbots.cclsp.top`）交给 APNs / FCM。
中转和苹果、Google 只看到密文，由手机自己解密后显示：

- iOS：通知服务扩展（`ios/NotificationService/`）解密。密钥放在 App 和扩展共用的钥匙串组 `group.com.kadaliao.dshbots` 里，
  解密代码两边共用（`ios/Shared/WebPush.swift`）。App 这一侧是 `ios/Runner/PushPlugin.swift`（权限、设备令牌、点开后跳到哪）。
- Android：`PushService.kt` 收 FCM 的 data 消息，用 App 私有存储里的密钥解密后自己显示，分「提问与审批」「任务」「Bot 的回复」三个通知渠道。
  Firebase 不用 google-services 插件：`python3 android/firebase_values.py google-services.json` 把项目参数写进 `android/app/src/main/res/values/firebase.xml`
  （`google_app_id`、`google_api_key`、`gcm_defaultSenderId`、`project_id`）就会启用。没有这个文件时，Android 上不注册推送，其他功能照常。
  这个文件不进仓库（`android/.gitignore`），发版构建前在本机生成；Firebase 项目是 `dsh-bots-420d5`。
- Dart 一侧：`lib/push/`。每次连上电脑，先到中转登记一次（之后只在令牌变了时更新），再在电脑上订阅（`mobile/push/subscribe`）。
  每台电脑可以单独关通知、选通知种类，在「电脑」页每台电脑的菜单里。删除电脑时注销登记。
- 没有 Google 服务的安卓手机（国内多数）收不到 FCM。App 发现这种情况，在通知设置里说明，并给一个「接到飞书」按钮：Bots 接上飞书后，提问、审批和汇报发到飞书。

Xcode 工程里的扩展 target 是 `ios/add_push_target.rb` 加的（只需运行一次，留着备查）。

## 演示模式

首屏的「先看看演示」加一台「演示电脑」：它不连任何电脑，所有接口由手机自己回答（`lib/demo/`），讲的是一个虚构团队在做「豆记 2.0」的发布。
里面的改动不保存。给还没装 Bots 的人试用，也给苹果审核用（审核说明见 `store/listing.md`）。
新页面读了演示没回答的接口时，`test/demo_test.dart` 会失败（`DemoApi.unknown`），在 `demo_api.dart` 里补上回答。

商店截图在演示电脑上截，每个主要页面一张：

```sh
flutter test integration_test/demo_tour_test.dart -d <模拟器> --dart-define=CLOCK=09:41
```

`CLOCK` 把 App 里的「现在」挪到今天 9:41，和模拟器状态栏一致（`lib/core/clock.dart`）。截图的握手见 `integration_test/ssh_connect.dart` 的 `shot`。

## 开发

```sh
cd mobile
flutter pub get
flutter analyze
flutter test
flutter run            # 连着的手机或打开的模拟器
```

`flutter test` 里有一个假的手机端口（`test/fake_harness.dart`），按接口约定检查 token、Host 和浏览器请求头。
SSH 那一段有一个要手动打开的端到端测试：它在临时目录里起一个只监听 127.0.0.1 的 sshd（不碰你的 `~/.ssh`，也不碰系统的 sshd），
用 App 生成的限制密钥走一遍完整连接：

```sh
DSH_BOTS_SSHD=1 flutter test test/ssh_e2e_test.dart
```

构建：

```sh
flutter build ios --simulator --debug   # 模拟器
flutter build apk --debug               # 需要 Android SDK 和 JDK
```

真机调试用你的开发者团队签名（`ios/Runner.xcodeproj` 里已经设好团队）。

发版：

- **iOS**：`flutter build ipa --release --build-number=<构建号>` 打出 App Store 用的包（自动签名，要能用登录钥匙串里的发布证书），
  再用 App Store Connect API key 上传：`xcrun altool --upload-app -f build/ios/ipa/*.ipa -t ios --apiKey <key id> --apiIssuer <issuer>`。
  版本号取 `pubspec.yaml` 的 `version`，要和 App Store Connect 里的版本一致。`Info.plist` 已写明 `ITSAppUsesNonExemptEncryption = NO`
  （只用标准加密算法，不在法国上架），上传后不用再答出口合规。只上 iPhone。
- **Android**：`flutter build apk --release`，放到发布页。签名密钥由 `android/key.properties` 指定（`storeFile`、`storePassword`、`keyAlias`、`keyPassword`，
  不进仓库）；没有它时用调试密钥签名，那样的包不能发。之后每一版都要用同一把密钥签，换了密钥，已装的用户就没法覆盖升级。

代码结构：

- `lib/core/`：接口模型、配对链接、发现文件、密钥、和面板一样的分组和状态文字。
- `lib/transport/`：SSH（`ssh_link.dart`，含本地转发 `local_forward.dart`）和 Tailscale 两种连接，以及每一步的失败原因。
- `lib/state/providers.dart`：电脑列表、当前连接、bot 列表的轮询（和面板一样：`state` 每 5 秒，有 bot 在忙时 `activity` 每 1.5 秒）。
- `lib/ui/`：页面。
