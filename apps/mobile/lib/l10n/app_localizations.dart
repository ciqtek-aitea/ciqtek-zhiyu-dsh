import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_localizations/flutter_localizations.dart';
import 'package:intl/intl.dart' as intl;

import 'app_localizations_en.dart';
import 'app_localizations_zh.dart';

// ignore_for_file: type=lint

/// Callers can lookup localized strings with an instance of AppLocalizations
/// returned by `AppLocalizations.of(context)`.
///
/// Applications need to include `AppLocalizations.delegate()` in their app's
/// `localizationDelegates` list, and the locales they support in the app's
/// `supportedLocales` list. For example:
///
/// ```dart
/// import 'l10n/app_localizations.dart';
///
/// return MaterialApp(
///   localizationsDelegates: AppLocalizations.localizationsDelegates,
///   supportedLocales: AppLocalizations.supportedLocales,
///   home: MyApplicationHome(),
/// );
/// ```
///
/// ## Update pubspec.yaml
///
/// Please make sure to update your pubspec.yaml to include the following
/// packages:
///
/// ```yaml
/// dependencies:
///   # Internationalization support.
///   flutter_localizations:
///     sdk: flutter
///   intl: any # Use the pinned version from flutter_localizations
///
///   # Rest of dependencies
/// ```
///
/// ## iOS Applications
///
/// iOS applications define key application metadata, including supported
/// locales, in an Info.plist file that is built into the application bundle.
/// To configure the locales supported by your app, you’ll need to edit this
/// file.
///
/// First, open your project’s ios/Runner.xcworkspace Xcode workspace file.
/// Then, in the Project Navigator, open the Info.plist file under the Runner
/// project’s Runner folder.
///
/// Next, select the Information Property List item, select Add Item from the
/// Editor menu, then select Localizations from the pop-up menu.
///
/// Select and expand the newly-created Localizations item then, for each
/// locale your application supports, add a new item and select the locale
/// you wish to add from the pop-up menu in the Value field. This list should
/// be consistent with the languages listed in the AppLocalizations.supportedLocales
/// property.
abstract class AppLocalizations {
  AppLocalizations(String locale)
    : localeName = intl.Intl.canonicalizedLocale(locale.toString());

  final String localeName;

  static AppLocalizations of(BuildContext context) {
    return Localizations.of<AppLocalizations>(context, AppLocalizations)!;
  }

  static const LocalizationsDelegate<AppLocalizations> delegate =
      _AppLocalizationsDelegate();

  /// A list of this localizations delegate along with the default localizations
  /// delegates.
  ///
  /// Returns a list of localizations delegates containing this delegate along with
  /// GlobalMaterialLocalizations.delegate, GlobalCupertinoLocalizations.delegate,
  /// and GlobalWidgetsLocalizations.delegate.
  ///
  /// Additional delegates can be added by appending to this list in
  /// MaterialApp. This list does not have to be used at all if a custom list
  /// of delegates is preferred or required.
  static const List<LocalizationsDelegate<dynamic>> localizationsDelegates =
      <LocalizationsDelegate<dynamic>>[
        delegate,
        GlobalMaterialLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
      ];

  /// A list of this localizations delegate's supported locales.
  static const List<Locale> supportedLocales = <Locale>[
    Locale('en'),
    Locale('zh'),
  ];

  /// No description provided for @appTitle.
  ///
  /// In en, this message translates to:
  /// **'DSH Bots'**
  String get appTitle;

  /// No description provided for @tabChat.
  ///
  /// In en, this message translates to:
  /// **'Chat'**
  String get tabChat;

  /// No description provided for @tabWaiting.
  ///
  /// In en, this message translates to:
  /// **'Waiting for you'**
  String get tabWaiting;

  /// No description provided for @tabBoard.
  ///
  /// In en, this message translates to:
  /// **'Board'**
  String get tabBoard;

  /// No description provided for @tabMore.
  ///
  /// In en, this message translates to:
  /// **'More'**
  String get tabMore;

  /// No description provided for @comingSoon.
  ///
  /// In en, this message translates to:
  /// **'This comes in a later version.'**
  String get comingSoon;

  /// No description provided for @computers.
  ///
  /// In en, this message translates to:
  /// **'Computers'**
  String get computers;

  /// No description provided for @addComputer.
  ///
  /// In en, this message translates to:
  /// **'Add a computer'**
  String get addComputer;

  /// No description provided for @noComputers.
  ///
  /// In en, this message translates to:
  /// **'No computer yet. Add the computer that runs DeepSeek Harness with Bots.'**
  String get noComputers;

  /// No description provided for @addViaSsh.
  ///
  /// In en, this message translates to:
  /// **'Over SSH'**
  String get addViaSsh;

  /// No description provided for @addViaSshHint.
  ///
  /// In en, this message translates to:
  /// **'The computer has Remote Login (SSH) on and this phone can reach it: on Tailscale, the same Wi‑Fi or a public address.'**
  String get addViaSshHint;

  /// No description provided for @addViaTailscale.
  ///
  /// In en, this message translates to:
  /// **'Tailscale direct'**
  String get addViaTailscale;

  /// No description provided for @addViaTailscaleHint.
  ///
  /// In en, this message translates to:
  /// **'Scan the code under Settings → Phone in the Bots panel.'**
  String get addViaTailscaleHint;

  /// No description provided for @inUse.
  ///
  /// In en, this message translates to:
  /// **'In use'**
  String get inUse;

  /// No description provided for @useComputer.
  ///
  /// In en, this message translates to:
  /// **'Use'**
  String get useComputer;

  /// No description provided for @remove.
  ///
  /// In en, this message translates to:
  /// **'Remove'**
  String get remove;

  /// No description provided for @removeComputerConfirm.
  ///
  /// In en, this message translates to:
  /// **'Remove {name} from this phone? The keys and tokens kept for it on this phone are deleted too.'**
  String removeComputerConfirm(String name);

  /// No description provided for @cancel.
  ///
  /// In en, this message translates to:
  /// **'Cancel'**
  String get cancel;

  /// No description provided for @computerName.
  ///
  /// In en, this message translates to:
  /// **'Name'**
  String get computerName;

  /// No description provided for @computerNameHint.
  ///
  /// In en, this message translates to:
  /// **'Mac mini at home'**
  String get computerNameHint;

  /// No description provided for @sshHost.
  ///
  /// In en, this message translates to:
  /// **'Address'**
  String get sshHost;

  /// No description provided for @sshHostHint.
  ///
  /// In en, this message translates to:
  /// **'100.x.y.z, mac.local or a domain'**
  String get sshHostHint;

  /// No description provided for @sshPort.
  ///
  /// In en, this message translates to:
  /// **'SSH port'**
  String get sshPort;

  /// No description provided for @sshUser.
  ///
  /// In en, this message translates to:
  /// **'User name'**
  String get sshUser;

  /// No description provided for @authMethod.
  ///
  /// In en, this message translates to:
  /// **'Sign in with'**
  String get authMethod;

  /// No description provided for @authGenerated.
  ///
  /// In en, this message translates to:
  /// **'A key made on this phone'**
  String get authGenerated;

  /// No description provided for @authImported.
  ///
  /// In en, this message translates to:
  /// **'My own private key'**
  String get authImported;

  /// No description provided for @authPassword.
  ///
  /// In en, this message translates to:
  /// **'Password'**
  String get authPassword;

  /// No description provided for @authRestrictedNote.
  ///
  /// In en, this message translates to:
  /// **'Recommended: the key made here can only reach the Bots phone port. A password or your own key can do anything your account can.'**
  String get authRestrictedNote;

  /// No description provided for @generatedKeyTitle.
  ///
  /// In en, this message translates to:
  /// **'Let this phone in'**
  String get generatedKeyTitle;

  /// No description provided for @generatedKeyCommand.
  ///
  /// In en, this message translates to:
  /// **'Run this in Terminal on the computer, signed in as the user above:'**
  String get generatedKeyCommand;

  /// No description provided for @generatedKeyLine.
  ///
  /// In en, this message translates to:
  /// **'Or add this line to ~/.ssh/authorized_keys:'**
  String get generatedKeyLine;

  /// No description provided for @copy.
  ///
  /// In en, this message translates to:
  /// **'Copy'**
  String get copy;

  /// No description provided for @copied.
  ///
  /// In en, this message translates to:
  /// **'Copied'**
  String get copied;

  /// No description provided for @privateKey.
  ///
  /// In en, this message translates to:
  /// **'Private key'**
  String get privateKey;

  /// No description provided for @passphrase.
  ///
  /// In en, this message translates to:
  /// **'Passphrase (leave empty if none)'**
  String get passphrase;

  /// No description provided for @password.
  ///
  /// In en, this message translates to:
  /// **'Password'**
  String get password;

  /// No description provided for @advanced.
  ///
  /// In en, this message translates to:
  /// **'Advanced'**
  String get advanced;

  /// No description provided for @dataFolder.
  ///
  /// In en, this message translates to:
  /// **'Harness data folder'**
  String get dataFolder;

  /// No description provided for @dataFolderHelp.
  ///
  /// In en, this message translates to:
  /// **'Relative to the home folder. Change it only if Harness runs with DSH_HOME.'**
  String get dataFolderHelp;

  /// No description provided for @phonePort.
  ///
  /// In en, this message translates to:
  /// **'Phone port'**
  String get phonePort;

  /// No description provided for @phonePortHelp.
  ///
  /// In en, this message translates to:
  /// **'The port under Settings → Phone in the panel: 7878 unless you changed it.'**
  String get phonePortHelp;

  /// No description provided for @fieldRequired.
  ///
  /// In en, this message translates to:
  /// **'Fill this in'**
  String get fieldRequired;

  /// No description provided for @fieldBadPort.
  ///
  /// In en, this message translates to:
  /// **'A port is a number from 1 to 65535'**
  String get fieldBadPort;

  /// No description provided for @fieldBadFolder.
  ///
  /// In en, this message translates to:
  /// **'Only letters, digits and . _ - / ~'**
  String get fieldBadFolder;

  /// No description provided for @fieldBadKey.
  ///
  /// In en, this message translates to:
  /// **'This is not a private key this app can read'**
  String get fieldBadKey;

  /// No description provided for @connectAndSave.
  ///
  /// In en, this message translates to:
  /// **'Connect and save'**
  String get connectAndSave;

  /// No description provided for @connecting.
  ///
  /// In en, this message translates to:
  /// **'Connecting…'**
  String get connecting;

  /// No description provided for @pairTitle.
  ///
  /// In en, this message translates to:
  /// **'Pair over Tailscale'**
  String get pairTitle;

  /// No description provided for @scanCode.
  ///
  /// In en, this message translates to:
  /// **'Point the camera at the code in the panel'**
  String get scanCode;

  /// No description provided for @pasteLink.
  ///
  /// In en, this message translates to:
  /// **'Or paste the link'**
  String get pasteLink;

  /// No description provided for @phoneName.
  ///
  /// In en, this message translates to:
  /// **'This phone\'s name'**
  String get phoneName;

  /// No description provided for @phoneNameHelp.
  ///
  /// In en, this message translates to:
  /// **'Shown in the panel\'s list of phones'**
  String get phoneNameHelp;

  /// No description provided for @pair.
  ///
  /// In en, this message translates to:
  /// **'Pair'**
  String get pair;

  /// No description provided for @badLink.
  ///
  /// In en, this message translates to:
  /// **'This is not a DSH Bots pairing link.'**
  String get badLink;

  /// No description provided for @pairExpired.
  ///
  /// In en, this message translates to:
  /// **'The code has expired (it lasts 5 minutes). Make a new one in the panel.'**
  String get pairExpired;

  /// No description provided for @pairInvalid.
  ///
  /// In en, this message translates to:
  /// **'The code was not accepted; it may have been used already. Make a new one in the panel.'**
  String get pairInvalid;

  /// No description provided for @pairTooMany.
  ///
  /// In en, this message translates to:
  /// **'Too many tries. Wait a minute, then make a new code.'**
  String get pairTooMany;

  /// No description provided for @cameraUnavailable.
  ///
  /// In en, this message translates to:
  /// **'The camera is not available. Paste the link instead, or allow the camera in Settings.'**
  String get cameraUnavailable;

  /// No description provided for @errSshUnreachable.
  ///
  /// In en, this message translates to:
  /// **'Can\'t reach SSH at {host}:{port}. Is the computer on, and can this phone reach it (Tailscale on, same network)?'**
  String errSshUnreachable(String host, String port);

  /// No description provided for @errSshAuth.
  ///
  /// In en, this message translates to:
  /// **'The computer refused the sign-in: the user name, password or key is wrong, or the key\'s line is not in ~/.ssh/authorized_keys yet.'**
  String get errSshAuth;

  /// No description provided for @errHostKeyChanged.
  ///
  /// In en, this message translates to:
  /// **'This computer\'s SSH fingerprint changed (it was {old}, now {now}). If you reinstalled it or it is another computer now, remove it and add it again; otherwise something may be posing as it, so don\'t connect.'**
  String errHostKeyChanged(String old, String now);

  /// No description provided for @errNoDiscovery.
  ///
  /// In en, this message translates to:
  /// **'{path} is not on the computer. Harness may not be running, or Bots is older than 0.24.'**
  String errNoDiscovery(String path);

  /// No description provided for @errPhoneOff.
  ///
  /// In en, this message translates to:
  /// **'Over SSH is switched off on this computer, under Settings → Phone in the panel. Switch it on and try again.'**
  String get errPhoneOff;

  /// No description provided for @errPortRefused.
  ///
  /// In en, this message translates to:
  /// **'Nothing answers on the computer\'s phone port 127.0.0.1:{port}. Harness may have just quit: open it and try again.'**
  String errPortRefused(String port);

  /// No description provided for @errForwardProhibited.
  ///
  /// In en, this message translates to:
  /// **'This key may only reach 127.0.0.1:{port}, and the phone port on the computer is another one (taken, or changed). Look under Settings → Phone in the panel.'**
  String errForwardProhibited(String port);

  /// No description provided for @errUnauthorizedSsh.
  ///
  /// In en, this message translates to:
  /// **'The computer did not accept the token; Harness may have just restarted. Try again.'**
  String get errUnauthorizedSsh;

  /// No description provided for @errUnauthorizedDevice.
  ///
  /// In en, this message translates to:
  /// **'This phone was removed in the panel. Pair it again.'**
  String get errUnauthorizedDevice;

  /// No description provided for @errForbidden.
  ///
  /// In en, this message translates to:
  /// **'The computer refused the request: it looked like a browser\'s, or the address is not one it serves.'**
  String get errForbidden;

  /// No description provided for @errBotsTooOld.
  ///
  /// In en, this message translates to:
  /// **'Bots on the computer is too old for this app (phone API {have}, this app needs {need}). Update Bots in Harness.'**
  String errBotsTooOld(String have, String need);

  /// No description provided for @errTailscaleUnreachable.
  ///
  /// In en, this message translates to:
  /// **'Can\'t reach {host}:{port}. Is Tailscale on on this phone, and is Tailscale direct on under Settings → Phone in the panel?'**
  String errTailscaleUnreachable(String host, String port);

  /// No description provided for @errDropped.
  ///
  /// In en, this message translates to:
  /// **'The connection dropped.'**
  String get errDropped;

  /// No description provided for @errOther.
  ///
  /// In en, this message translates to:
  /// **'Something went wrong: {detail}'**
  String errOther(String detail);

  /// No description provided for @retry.
  ///
  /// In en, this message translates to:
  /// **'Try again'**
  String get retry;

  /// No description provided for @dispatcher.
  ///
  /// In en, this message translates to:
  /// **'Dispatcher'**
  String get dispatcher;

  /// No description provided for @otherBots.
  ///
  /// In en, this message translates to:
  /// **'Other'**
  String get otherBots;

  /// No description provided for @teamLead.
  ///
  /// In en, this message translates to:
  /// **'Lead'**
  String get teamLead;

  /// No description provided for @statusRunning.
  ///
  /// In en, this message translates to:
  /// **'Working'**
  String get statusRunning;

  /// No description provided for @statusIdle.
  ///
  /// In en, this message translates to:
  /// **'Idle'**
  String get statusIdle;

  /// No description provided for @statusOffline.
  ///
  /// In en, this message translates to:
  /// **'Offline'**
  String get statusOffline;

  /// No description provided for @askingBadge.
  ///
  /// In en, this message translates to:
  /// **'{n} waiting for your answer'**
  String askingBadge(int n);

  /// No description provided for @noBots.
  ///
  /// In en, this message translates to:
  /// **'No bots yet.'**
  String get noBots;

  /// No description provided for @avatarDrawing.
  ///
  /// In en, this message translates to:
  /// **'Drawing a new avatar…'**
  String get avatarDrawing;

  /// No description provided for @botsVersion.
  ///
  /// In en, this message translates to:
  /// **'Bots {version} on {computer}'**
  String botsVersion(String version, String computer);

  /// No description provided for @actThinking.
  ///
  /// In en, this message translates to:
  /// **'Thinking'**
  String get actThinking;

  /// No description provided for @actWriting.
  ///
  /// In en, this message translates to:
  /// **'Writing the reply'**
  String get actWriting;

  /// No description provided for @actRun.
  ///
  /// In en, this message translates to:
  /// **'Running {detail}'**
  String actRun(String detail);

  /// No description provided for @actRunBare.
  ///
  /// In en, this message translates to:
  /// **'Running a command'**
  String get actRunBare;

  /// No description provided for @actRead.
  ///
  /// In en, this message translates to:
  /// **'Reading {detail}'**
  String actRead(String detail);

  /// No description provided for @actReadBare.
  ///
  /// In en, this message translates to:
  /// **'Reading a file'**
  String get actReadBare;

  /// No description provided for @actEdit.
  ///
  /// In en, this message translates to:
  /// **'Editing {detail}'**
  String actEdit(String detail);

  /// No description provided for @actEditBare.
  ///
  /// In en, this message translates to:
  /// **'Editing a file'**
  String get actEditBare;

  /// No description provided for @actWrite.
  ///
  /// In en, this message translates to:
  /// **'Writing {detail}'**
  String actWrite(String detail);

  /// No description provided for @actWriteBare.
  ///
  /// In en, this message translates to:
  /// **'Writing a file'**
  String get actWriteBare;

  /// No description provided for @actFind.
  ///
  /// In en, this message translates to:
  /// **'Looking for {detail}'**
  String actFind(String detail);

  /// No description provided for @actFindBare.
  ///
  /// In en, this message translates to:
  /// **'Looking through files'**
  String get actFindBare;

  /// No description provided for @actSearch.
  ///
  /// In en, this message translates to:
  /// **'Searching for “{detail}”'**
  String actSearch(String detail);

  /// No description provided for @actSearchBare.
  ///
  /// In en, this message translates to:
  /// **'Searching the web'**
  String get actSearchBare;

  /// No description provided for @actFetch.
  ///
  /// In en, this message translates to:
  /// **'Reading {detail}'**
  String actFetch(String detail);

  /// No description provided for @actFetchBare.
  ///
  /// In en, this message translates to:
  /// **'Reading a web page'**
  String get actFetchBare;

  /// No description provided for @actDelegate.
  ///
  /// In en, this message translates to:
  /// **'Handing work to {detail}'**
  String actDelegate(String detail);

  /// No description provided for @actFollowup.
  ///
  /// In en, this message translates to:
  /// **'Writing to task {detail}'**
  String actFollowup(String detail);

  /// No description provided for @actReport.
  ///
  /// In en, this message translates to:
  /// **'Reporting back'**
  String get actReport;

  /// No description provided for @actAsk.
  ///
  /// In en, this message translates to:
  /// **'Asking you'**
  String get actAsk;

  /// No description provided for @actDraw.
  ///
  /// In en, this message translates to:
  /// **'Drawing a picture'**
  String get actDraw;

  /// No description provided for @actHelper.
  ///
  /// In en, this message translates to:
  /// **'Helper: {detail}'**
  String actHelper(String detail);

  /// No description provided for @actHelperBare.
  ///
  /// In en, this message translates to:
  /// **'Working with a helper'**
  String get actHelperBare;

  /// No description provided for @actSkill.
  ///
  /// In en, this message translates to:
  /// **'Using the skill {detail}'**
  String actSkill(String detail);

  /// No description provided for @actSkillBare.
  ///
  /// In en, this message translates to:
  /// **'Loading a skill'**
  String get actSkillBare;

  /// No description provided for @actMemory.
  ///
  /// In en, this message translates to:
  /// **'Searching memory for “{detail}”'**
  String actMemory(String detail);

  /// No description provided for @actMemoryBare.
  ///
  /// In en, this message translates to:
  /// **'Searching memory'**
  String get actMemoryBare;

  /// No description provided for @actRemember.
  ///
  /// In en, this message translates to:
  /// **'Updating memory'**
  String get actRemember;

  /// No description provided for @actReply.
  ///
  /// In en, this message translates to:
  /// **'Replying in a chat'**
  String get actReply;

  /// No description provided for @actRecall.
  ///
  /// In en, this message translates to:
  /// **'Looking up {detail}'**
  String actRecall(String detail);

  /// No description provided for @actRecallBare.
  ///
  /// In en, this message translates to:
  /// **'Looking something up'**
  String get actRecallBare;

  /// No description provided for @actTeam.
  ///
  /// In en, this message translates to:
  /// **'Updating the team'**
  String get actTeam;

  /// No description provided for @actSchedule.
  ///
  /// In en, this message translates to:
  /// **'Scheduling'**
  String get actSchedule;

  /// No description provided for @actPlan.
  ///
  /// In en, this message translates to:
  /// **'Updating its plan'**
  String get actPlan;

  /// No description provided for @actJob.
  ///
  /// In en, this message translates to:
  /// **'Checking a background job'**
  String get actJob;

  /// No description provided for @actOffice.
  ///
  /// In en, this message translates to:
  /// **'Working on a document'**
  String get actOffice;

  /// No description provided for @actTool.
  ///
  /// In en, this message translates to:
  /// **'Using {detail}'**
  String actTool(String detail);

  /// No description provided for @appVersion.
  ///
  /// In en, this message translates to:
  /// **'App version {version}'**
  String appVersion(String version);

  /// No description provided for @edit.
  ///
  /// In en, this message translates to:
  /// **'Edit'**
  String get edit;

  /// No description provided for @saveAnyway.
  ///
  /// In en, this message translates to:
  /// **'Save anyway'**
  String get saveAnyway;

  /// No description provided for @pairWith.
  ///
  /// In en, this message translates to:
  /// **'Pair with {name} at {address}'**
  String pairWith(String name, String address);

  /// No description provided for @newComputer.
  ///
  /// In en, this message translates to:
  /// **'New computer'**
  String get newComputer;

  /// No description provided for @editComputer.
  ///
  /// In en, this message translates to:
  /// **'Edit computer'**
  String get editComputer;

  /// No description provided for @you.
  ///
  /// In en, this message translates to:
  /// **'You'**
  String get you;

  /// No description provided for @scheduler.
  ///
  /// In en, this message translates to:
  /// **'Schedule'**
  String get scheduler;

  /// No description provided for @today.
  ///
  /// In en, this message translates to:
  /// **'Today'**
  String get today;

  /// No description provided for @toName.
  ///
  /// In en, this message translates to:
  /// **'to {name}'**
  String toName(String name);

  /// No description provided for @showMore.
  ///
  /// In en, this message translates to:
  /// **'Show more'**
  String get showMore;

  /// No description provided for @showLess.
  ///
  /// In en, this message translates to:
  /// **'Show less'**
  String get showLess;

  /// No description provided for @loading.
  ///
  /// In en, this message translates to:
  /// **'Loading…'**
  String get loading;

  /// No description provided for @chatFailed.
  ///
  /// In en, this message translates to:
  /// **'The chat could not be read.'**
  String get chatFailed;

  /// No description provided for @chatEmptyTitle.
  ///
  /// In en, this message translates to:
  /// **'Say hi to {name}'**
  String chatEmptyTitle(String name);

  /// No description provided for @chatEmptyBody.
  ///
  /// In en, this message translates to:
  /// **'Messages you send land in this bot’s own conversation, where it works on them with its persona, skills and apps.'**
  String get chatEmptyBody;

  /// No description provided for @suggestP1.
  ///
  /// In en, this message translates to:
  /// **'Here is what I am working on this week. Help me plan it and hand out the work.'**
  String get suggestP1;

  /// No description provided for @suggestP2.
  ///
  /// In en, this message translates to:
  /// **'Ask everyone for a status update and give me a short summary.'**
  String get suggestP2;

  /// No description provided for @suggestP3.
  ///
  /// In en, this message translates to:
  /// **'What do you need to know about my business to be useful?'**
  String get suggestP3;

  /// No description provided for @suggestB1.
  ///
  /// In en, this message translates to:
  /// **'Introduce yourself: what can you do for me, and what do you need from me?'**
  String get suggestB1;

  /// No description provided for @suggestB2.
  ///
  /// In en, this message translates to:
  /// **'Look at what is on your plate and suggest the first thing to do today.'**
  String get suggestB2;

  /// No description provided for @suggestB3.
  ///
  /// In en, this message translates to:
  /// **'Show me which of your skills and apps are ready, and which still need setup.'**
  String get suggestB3;

  /// No description provided for @workingPlain.
  ///
  /// In en, this message translates to:
  /// **'Working…'**
  String get workingPlain;

  /// No description provided for @liveTotal.
  ///
  /// In en, this message translates to:
  /// **'step {n} · {time} so far'**
  String liveTotal(int n, String time);

  /// No description provided for @elapsedS.
  ///
  /// In en, this message translates to:
  /// **'{s}s'**
  String elapsedS(int s);

  /// No description provided for @elapsedM.
  ///
  /// In en, this message translates to:
  /// **'{m}m {s}s'**
  String elapsedM(int m, String s);

  /// No description provided for @elapsedH.
  ///
  /// In en, this message translates to:
  /// **'{h}h {m}m'**
  String elapsedH(int h, String m);

  /// No description provided for @justNow.
  ///
  /// In en, this message translates to:
  /// **'just now'**
  String get justNow;

  /// No description provided for @agoMin.
  ///
  /// In en, this message translates to:
  /// **'{n} min ago'**
  String agoMin(int n);

  /// No description provided for @agoHour.
  ///
  /// In en, this message translates to:
  /// **'{n} h ago'**
  String agoHour(int n);

  /// No description provided for @agoDay.
  ///
  /// In en, this message translates to:
  /// **'{n} d ago'**
  String agoDay(int n);

  /// No description provided for @composer.
  ///
  /// In en, this message translates to:
  /// **'Message @{handle}'**
  String composer(String handle);

  /// No description provided for @replyAction.
  ///
  /// In en, this message translates to:
  /// **'Reply'**
  String get replyAction;

  /// No description provided for @replyingTo.
  ///
  /// In en, this message translates to:
  /// **'Replying to {name}'**
  String replyingTo(String name);

  /// No description provided for @cancelReply.
  ///
  /// In en, this message translates to:
  /// **'Cancel the reply'**
  String get cancelReply;

  /// No description provided for @threadWord.
  ///
  /// In en, this message translates to:
  /// **'Thread'**
  String get threadWord;

  /// No description provided for @threadReplyOne.
  ///
  /// In en, this message translates to:
  /// **'1 reply'**
  String get threadReplyOne;

  /// No description provided for @threadReplies.
  ///
  /// In en, this message translates to:
  /// **'{n} replies'**
  String threadReplies(int n);

  /// No description provided for @threadUnread.
  ///
  /// In en, this message translates to:
  /// **'{n} new'**
  String threadUnread(int n);

  /// No description provided for @threadEmpty.
  ///
  /// In en, this message translates to:
  /// **'No replies yet. Replying here quotes this message'**
  String get threadEmpty;

  /// No description provided for @quoteWho.
  ///
  /// In en, this message translates to:
  /// **'{name}: '**
  String quoteWho(String name);

  /// No description provided for @threadComposer.
  ///
  /// In en, this message translates to:
  /// **'Reply in this thread'**
  String get threadComposer;

  /// No description provided for @threadRunning.
  ///
  /// In en, this message translates to:
  /// **'Replying…'**
  String get threadRunning;

  /// No description provided for @openThread.
  ///
  /// In en, this message translates to:
  /// **'Open the thread'**
  String get openThread;

  /// No description provided for @movedIn.
  ///
  /// In en, this message translates to:
  /// **'Moved into this thread'**
  String get movedIn;

  /// No description provided for @msgPending.
  ///
  /// In en, this message translates to:
  /// **'Queued'**
  String get msgPending;

  /// No description provided for @msgFailed.
  ///
  /// In en, this message translates to:
  /// **'Not sent'**
  String get msgFailed;

  /// No description provided for @resend.
  ///
  /// In en, this message translates to:
  /// **'Send again'**
  String get resend;

  /// No description provided for @sendFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not send the message.'**
  String get sendFailed;

  /// No description provided for @actionFailed.
  ///
  /// In en, this message translates to:
  /// **'That did not work.'**
  String get actionFailed;

  /// No description provided for @listSep.
  ///
  /// In en, this message translates to:
  /// **', '**
  String get listSep;

  /// No description provided for @viaChannel.
  ///
  /// In en, this message translates to:
  /// **'{app} · {who}'**
  String viaChannel(String app, String who);

  /// No description provided for @notSentChats.
  ///
  /// In en, this message translates to:
  /// **'Not sent to any chat: this turn involved several ({chats}).'**
  String notSentChats(String chats);

  /// No description provided for @deliveredNotSent.
  ///
  /// In en, this message translates to:
  /// **'Not sent to a topic'**
  String get deliveredNotSent;

  /// No description provided for @openTask.
  ///
  /// In en, this message translates to:
  /// **'Open task'**
  String get openTask;

  /// No description provided for @addedToTask.
  ///
  /// In en, this message translates to:
  /// **'Added'**
  String get addedToTask;

  /// No description provided for @scheduled.
  ///
  /// In en, this message translates to:
  /// **'Scheduled'**
  String get scheduled;

  /// No description provided for @newTopic.
  ///
  /// In en, this message translates to:
  /// **'New topic'**
  String get newTopic;

  /// No description provided for @newTopicDone.
  ///
  /// In en, this message translates to:
  /// **'{name} starts a new topic'**
  String newTopicDone(String name);

  /// No description provided for @topicDivider.
  ///
  /// In en, this message translates to:
  /// **'New topic · {reason}'**
  String topicDivider(String reason);

  /// No description provided for @topicReasonManual.
  ///
  /// In en, this message translates to:
  /// **'started by you'**
  String get topicReasonManual;

  /// No description provided for @topicReasonIdle.
  ///
  /// In en, this message translates to:
  /// **'after a quiet spell'**
  String get topicReasonIdle;

  /// No description provided for @topicReasonContext.
  ///
  /// In en, this message translates to:
  /// **'the conversation grew large'**
  String get topicReasonContext;

  /// No description provided for @feishu.
  ///
  /// In en, this message translates to:
  /// **'Feishu'**
  String get feishu;

  /// No description provided for @deliveredSave.
  ///
  /// In en, this message translates to:
  /// **'Download'**
  String get deliveredSave;

  /// No description provided for @deliveredShareHint.
  ///
  /// In en, this message translates to:
  /// **'Tap to download and share'**
  String get deliveredShareHint;

  /// No description provided for @deliveredGone.
  ///
  /// In en, this message translates to:
  /// **'No longer there: moved or deleted'**
  String get deliveredGone;

  /// No description provided for @deliveredSaveFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not download it'**
  String get deliveredSaveFailed;

  /// No description provided for @downloading.
  ///
  /// In en, this message translates to:
  /// **'Downloading…'**
  String get downloading;

  /// No description provided for @copyText.
  ///
  /// In en, this message translates to:
  /// **'Copy text'**
  String get copyText;

  /// No description provided for @imageOf.
  ///
  /// In en, this message translates to:
  /// **'Image {n} of {count}'**
  String imageOf(int n, int count);

  /// No description provided for @attachPhotos.
  ///
  /// In en, this message translates to:
  /// **'Photos'**
  String get attachPhotos;

  /// No description provided for @attachCamera.
  ///
  /// In en, this message translates to:
  /// **'Camera'**
  String get attachCamera;

  /// No description provided for @attachFile.
  ///
  /// In en, this message translates to:
  /// **'Reference a file'**
  String get attachFile;

  /// No description provided for @attachFileHint.
  ///
  /// In en, this message translates to:
  /// **'A file on the computer, by its path'**
  String get attachFileHint;

  /// No description provided for @imageFailed.
  ///
  /// In en, this message translates to:
  /// **'The image could not be stored'**
  String get imageFailed;

  /// No description provided for @imageUnsupported.
  ///
  /// In en, this message translates to:
  /// **'Only PNG, JPEG, WebP and GIF images can be sent'**
  String get imageUnsupported;

  /// No description provided for @uploading.
  ///
  /// In en, this message translates to:
  /// **'Uploading…'**
  String get uploading;

  /// No description provided for @tooManyImages.
  ///
  /// In en, this message translates to:
  /// **'At most 10 images a message'**
  String get tooManyImages;

  /// No description provided for @tooManyFiles.
  ///
  /// In en, this message translates to:
  /// **'At most 10 files a message'**
  String get tooManyFiles;

  /// No description provided for @photosDenied.
  ///
  /// In en, this message translates to:
  /// **'DSH Bots may not read your photos. Allow it in Settings.'**
  String get photosDenied;

  /// No description provided for @cameraDenied.
  ///
  /// In en, this message translates to:
  /// **'DSH Bots may not use the camera. Allow it in Settings.'**
  String get cameraDenied;

  /// No description provided for @filePickerSearch.
  ///
  /// In en, this message translates to:
  /// **'Search by file name, or paste a full path'**
  String get filePickerSearch;

  /// No description provided for @filePickerIn.
  ///
  /// In en, this message translates to:
  /// **'Files in {dir}'**
  String filePickerIn(String dir);

  /// No description provided for @filePickerEmpty.
  ///
  /// In en, this message translates to:
  /// **'No file matches'**
  String get filePickerEmpty;

  /// No description provided for @filePickerMore.
  ///
  /// In en, this message translates to:
  /// **'More files match: type more of the name'**
  String get filePickerMore;

  /// No description provided for @filePickerFailed.
  ///
  /// In en, this message translates to:
  /// **'The files could not be listed'**
  String get filePickerFailed;

  /// No description provided for @send.
  ///
  /// In en, this message translates to:
  /// **'Send'**
  String get send;

  /// No description provided for @removeAttachment.
  ///
  /// In en, this message translates to:
  /// **'Remove'**
  String get removeAttachment;

  /// No description provided for @askTitle.
  ///
  /// In en, this message translates to:
  /// **'{name} is asking you'**
  String askTitle(String name);

  /// No description provided for @askNativeTitle.
  ///
  /// In en, this message translates to:
  /// **'{name} is waiting for you in the conversation'**
  String askNativeTitle(String name);

  /// No description provided for @askNativeHint.
  ///
  /// In en, this message translates to:
  /// **'Answer this one in the conversation.'**
  String get askNativeHint;

  /// No description provided for @askApprovalTitle.
  ///
  /// In en, this message translates to:
  /// **'{name} is waiting for your approval'**
  String askApprovalTitle(String name);

  /// No description provided for @askApprovalTool.
  ///
  /// In en, this message translates to:
  /// **'Tool: {tool}'**
  String askApprovalTool(String tool);

  /// No description provided for @askApprovalHint.
  ///
  /// In en, this message translates to:
  /// **'Allowing it lets this one call go ahead. You can also decide in the conversation.'**
  String get askApprovalHint;

  /// No description provided for @approvalAllowOnce.
  ///
  /// In en, this message translates to:
  /// **'Allow once'**
  String get approvalAllowOnce;

  /// No description provided for @approvalReject.
  ///
  /// In en, this message translates to:
  /// **'Reject'**
  String get approvalReject;

  /// No description provided for @askContinued.
  ///
  /// In en, this message translates to:
  /// **'{name} went on with other work; your answer still reaches it.'**
  String askContinued(String name);

  /// No description provided for @askMulti.
  ///
  /// In en, this message translates to:
  /// **'Choose all that apply'**
  String get askMulti;

  /// No description provided for @askOtherPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Or type your own answer'**
  String get askOtherPlaceholder;

  /// No description provided for @askFreePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Type your answer'**
  String get askFreePlaceholder;

  /// No description provided for @askSubmit.
  ///
  /// In en, this message translates to:
  /// **'Submit'**
  String get askSubmit;

  /// No description provided for @askFailed.
  ///
  /// In en, this message translates to:
  /// **'The answer could not be sent.'**
  String get askFailed;

  /// No description provided for @askForTask.
  ///
  /// In en, this message translates to:
  /// **'Task: {title}'**
  String askForTask(String title);

  /// No description provided for @needsYouEmpty.
  ///
  /// In en, this message translates to:
  /// **'Nothing waits for you.'**
  String get needsYouEmpty;

  /// No description provided for @asksSection.
  ///
  /// In en, this message translates to:
  /// **'Questions and approvals'**
  String get asksSection;

  /// No description provided for @tasksNeeds.
  ///
  /// In en, this message translates to:
  /// **'Tasks that need you'**
  String get tasksNeeds;

  /// No description provided for @stageQuestion.
  ///
  /// In en, this message translates to:
  /// **'Needs your answer'**
  String get stageQuestion;

  /// No description provided for @stageFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed'**
  String get stageFailed;

  /// No description provided for @stageStalled.
  ///
  /// In en, this message translates to:
  /// **'Stuck'**
  String get stageStalled;

  /// No description provided for @stageQueued.
  ///
  /// In en, this message translates to:
  /// **'Queued'**
  String get stageQueued;

  /// No description provided for @stageWorking.
  ///
  /// In en, this message translates to:
  /// **'Working'**
  String get stageWorking;

  /// No description provided for @stageDone.
  ///
  /// In en, this message translates to:
  /// **'Done'**
  String get stageDone;

  /// No description provided for @stageStopped.
  ///
  /// In en, this message translates to:
  /// **'Stopped'**
  String get stageStopped;

  /// No description provided for @reportProgress.
  ///
  /// In en, this message translates to:
  /// **'Progress'**
  String get reportProgress;

  /// No description provided for @reportDone.
  ///
  /// In en, this message translates to:
  /// **'Done'**
  String get reportDone;

  /// No description provided for @reportBlocked.
  ///
  /// In en, this message translates to:
  /// **'Blocked'**
  String get reportBlocked;

  /// No description provided for @reportQuestion.
  ///
  /// In en, this message translates to:
  /// **'Question'**
  String get reportQuestion;

  /// No description provided for @askingChip.
  ///
  /// In en, this message translates to:
  /// **'Asks you'**
  String get askingChip;

  /// No description provided for @approvalChip.
  ///
  /// In en, this message translates to:
  /// **'Needs your approval'**
  String get approvalChip;

  /// No description provided for @askedByYou.
  ///
  /// In en, this message translates to:
  /// **'asked by you'**
  String get askedByYou;

  /// No description provided for @askedBy.
  ///
  /// In en, this message translates to:
  /// **'asked by {name}'**
  String askedBy(String name);

  /// No description provided for @untitledTask.
  ///
  /// In en, this message translates to:
  /// **'Untitled task'**
  String get untitledTask;

  /// No description provided for @taskRetry.
  ///
  /// In en, this message translates to:
  /// **'Retry'**
  String get taskRetry;

  /// No description provided for @taskClose.
  ///
  /// In en, this message translates to:
  /// **'Mark done'**
  String get taskClose;

  /// No description provided for @taskStop.
  ///
  /// In en, this message translates to:
  /// **'Stop'**
  String get taskStop;

  /// No description provided for @taskDidStop.
  ///
  /// In en, this message translates to:
  /// **'Task stopped.'**
  String get taskDidStop;

  /// No description provided for @taskDidRetry.
  ///
  /// In en, this message translates to:
  /// **'Task started again.'**
  String get taskDidRetry;

  /// No description provided for @taskDidClose.
  ///
  /// In en, this message translates to:
  /// **'Task marked done.'**
  String get taskDidClose;

  /// No description provided for @taskStopTitle.
  ///
  /// In en, this message translates to:
  /// **'Stop “{title}”?'**
  String taskStopTitle(String title);

  /// No description provided for @taskStopBody.
  ///
  /// In en, this message translates to:
  /// **'{name} stops working on it now. You can retry it later.'**
  String taskStopBody(String name);

  /// No description provided for @taskCloseTitle.
  ///
  /// In en, this message translates to:
  /// **'Mark “{title}” done?'**
  String taskCloseTitle(String title);

  /// No description provided for @taskCloseBody.
  ///
  /// In en, this message translates to:
  /// **'{name} stops working on it, and the task counts as done.'**
  String taskCloseBody(String name);

  /// No description provided for @taskStarted.
  ///
  /// In en, this message translates to:
  /// **'started {when}'**
  String taskStarted(String when);

  /// No description provided for @taskReports.
  ///
  /// In en, this message translates to:
  /// **'Reports'**
  String get taskReports;

  /// No description provided for @taskNoReports.
  ///
  /// In en, this message translates to:
  /// **'No report yet. {name} reports when it is done, stuck, or has a question.'**
  String taskNoReports(String name);

  /// No description provided for @taskAsked.
  ///
  /// In en, this message translates to:
  /// **'What was asked'**
  String get taskAsked;

  /// No description provided for @taskMissing.
  ///
  /// In en, this message translates to:
  /// **'This task is not available. It may have been archived.'**
  String get taskMissing;

  /// No description provided for @taskArchived.
  ///
  /// In en, this message translates to:
  /// **'This task is archived. A new message in its chat goes to the dispatcher.'**
  String get taskArchived;

  /// No description provided for @taskMessagePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Add to this task…'**
  String get taskMessagePlaceholder;

  /// No description provided for @taskAnswerPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Answer {name}…'**
  String taskAnswerPlaceholder(String name);

  /// No description provided for @taskMessageSent.
  ///
  /// In en, this message translates to:
  /// **'Sent to {name}.'**
  String taskMessageSent(String name);

  /// No description provided for @taskTitle.
  ///
  /// In en, this message translates to:
  /// **'Task'**
  String get taskTitle;

  /// No description provided for @more.
  ///
  /// In en, this message translates to:
  /// **'More'**
  String get more;

  /// No description provided for @notifications.
  ///
  /// In en, this message translates to:
  /// **'Notifications'**
  String get notifications;

  /// No description provided for @pushReceive.
  ///
  /// In en, this message translates to:
  /// **'Notifications from this computer'**
  String get pushReceive;

  /// No description provided for @pushKindAsks.
  ///
  /// In en, this message translates to:
  /// **'Questions and approvals'**
  String get pushKindAsks;

  /// No description provided for @pushKindTasks.
  ///
  /// In en, this message translates to:
  /// **'Tasks that failed or stalled'**
  String get pushKindTasks;

  /// No description provided for @pushKindMessages.
  ///
  /// In en, this message translates to:
  /// **'Bots\' replies to you'**
  String get pushKindMessages;

  /// No description provided for @pushKindsHint.
  ///
  /// In en, this message translates to:
  /// **'Nothing is sent while you are at the computer. What a notification says is encrypted on the computer; only this phone can read it.'**
  String get pushKindsHint;

  /// No description provided for @pushOn.
  ///
  /// In en, this message translates to:
  /// **'On'**
  String get pushOn;

  /// No description provided for @pushOff.
  ///
  /// In en, this message translates to:
  /// **'Off'**
  String get pushOff;

  /// No description provided for @pushLater.
  ///
  /// In en, this message translates to:
  /// **'On from the next connection to this computer'**
  String get pushLater;

  /// No description provided for @pushPermission.
  ///
  /// In en, this message translates to:
  /// **'Notifications for DSH Bots are off in Settings'**
  String get pushPermission;

  /// No description provided for @pushOpenSettings.
  ///
  /// In en, this message translates to:
  /// **'Open Settings'**
  String get pushOpenSettings;

  /// No description provided for @pushToken.
  ///
  /// In en, this message translates to:
  /// **'This phone got no push token. Check the network; it is tried again on the next connection.'**
  String get pushToken;

  /// No description provided for @pushRelay.
  ///
  /// In en, this message translates to:
  /// **'Could not reach the push relay; trying again at the next connection'**
  String get pushRelay;

  /// No description provided for @pushComputer.
  ///
  /// In en, this message translates to:
  /// **'The computer did not accept this phone; trying again at the next connection'**
  String get pushComputer;

  /// No description provided for @pushUnsupported.
  ///
  /// In en, this message translates to:
  /// **'The Bots plugin on this computer has no notifications yet: update it to 0.24 or later'**
  String get pushUnsupported;

  /// No description provided for @pushError.
  ///
  /// In en, this message translates to:
  /// **'Something went wrong; trying again at the next connection'**
  String get pushError;

  /// No description provided for @pushTest.
  ///
  /// In en, this message translates to:
  /// **'Send a test notification'**
  String get pushTest;

  /// No description provided for @pushTestSent.
  ///
  /// In en, this message translates to:
  /// **'Sent. It should arrive in a few seconds.'**
  String get pushTestSent;

  /// No description provided for @pushTestFailed.
  ///
  /// In en, this message translates to:
  /// **'The computer could not send it'**
  String get pushTestFailed;

  /// No description provided for @needs.
  ///
  /// In en, this message translates to:
  /// **'Requests'**
  String get needs;

  /// No description provided for @needsYou.
  ///
  /// In en, this message translates to:
  /// **'Waiting for you'**
  String get needsYou;

  /// No description provided for @needsWorking.
  ///
  /// In en, this message translates to:
  /// **'In progress'**
  String get needsWorking;

  /// No description provided for @needsWorkingEmpty.
  ///
  /// In en, this message translates to:
  /// **'Nothing is in progress.'**
  String get needsWorkingEmpty;

  /// No description provided for @needsDone.
  ///
  /// In en, this message translates to:
  /// **'Done'**
  String get needsDone;

  /// No description provided for @needsDoneEmpty.
  ///
  /// In en, this message translates to:
  /// **'Nothing delivered yet.'**
  String get needsDoneEmpty;

  /// No description provided for @needsShowStopped.
  ///
  /// In en, this message translates to:
  /// **'Show dropped ({n})'**
  String needsShowStopped(int n);

  /// No description provided for @needsHideStopped.
  ///
  /// In en, this message translates to:
  /// **'Hide dropped'**
  String get needsHideStopped;

  /// No description provided for @needsEmptyTitle.
  ///
  /// In en, this message translates to:
  /// **'No requests yet'**
  String get needsEmptyTitle;

  /// No description provided for @needsEmptyBody.
  ///
  /// In en, this message translates to:
  /// **'File a card with New card, or ask your dispatcher for something in the chat. Each request shows up here as a card, with how far the team got.'**
  String get needsEmptyBody;

  /// No description provided for @needsUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Could not load your requests.'**
  String get needsUnavailable;

  /// No description provided for @needsWeek.
  ///
  /// In en, this message translates to:
  /// **'This week: {n} requests · {done} done · {working} in progress · {waiting} waiting for you'**
  String needsWeek(int done, int n, int waiting, int working);

  /// No description provided for @needsAllTasks.
  ///
  /// In en, this message translates to:
  /// **'All tasks'**
  String get needsAllTasks;

  /// No description provided for @needStatusWaiting.
  ///
  /// In en, this message translates to:
  /// **'Waiting for you'**
  String get needStatusWaiting;

  /// No description provided for @needStatusWorking.
  ///
  /// In en, this message translates to:
  /// **'In progress'**
  String get needStatusWorking;

  /// No description provided for @needStatusFailed.
  ///
  /// In en, this message translates to:
  /// **'Not done'**
  String get needStatusFailed;

  /// No description provided for @needStatusDone.
  ///
  /// In en, this message translates to:
  /// **'Done'**
  String get needStatusDone;

  /// No description provided for @needStatusStopped.
  ///
  /// In en, this message translates to:
  /// **'Dropped'**
  String get needStatusStopped;

  /// No description provided for @needStatusTodo.
  ///
  /// In en, this message translates to:
  /// **'To do'**
  String get needStatusTodo;

  /// No description provided for @needWorkingOf.
  ///
  /// In en, this message translates to:
  /// **'{done}/{total} done'**
  String needWorkingOf(int done, int total);

  /// No description provided for @needSomeFailed.
  ///
  /// In en, this message translates to:
  /// **'{n} of its tasks did not get done'**
  String needSomeFailed(int n);

  /// No description provided for @needSomeStalled.
  ///
  /// In en, this message translates to:
  /// **'{n} of its tasks got stuck'**
  String needSomeStalled(int n);

  /// No description provided for @needDelivered.
  ///
  /// In en, this message translates to:
  /// **'delivered {when}'**
  String needDelivered(String when);

  /// No description provided for @needAsked.
  ///
  /// In en, this message translates to:
  /// **'asked {when}'**
  String needAsked(String when);

  /// No description provided for @allNeeds.
  ///
  /// In en, this message translates to:
  /// **'All requests'**
  String get allNeeds;

  /// No description provided for @needMissing.
  ///
  /// In en, this message translates to:
  /// **'This request is not available.'**
  String get needMissing;

  /// No description provided for @needYourWords.
  ///
  /// In en, this message translates to:
  /// **'What you said'**
  String get needYourWords;

  /// No description provided for @needAutoHint.
  ///
  /// In en, this message translates to:
  /// **'Titled with your own words: the dispatcher did not restate it.'**
  String get needAutoHint;

  /// No description provided for @needResults.
  ///
  /// In en, this message translates to:
  /// **'What was delivered'**
  String get needResults;

  /// No description provided for @needNoResults.
  ///
  /// In en, this message translates to:
  /// **'Nothing delivered yet.'**
  String get needNoResults;

  /// No description provided for @cardNoTasks.
  ///
  /// In en, this message translates to:
  /// **'No tasks yet.'**
  String get cardNoTasks;

  /// No description provided for @needTasks.
  ///
  /// In en, this message translates to:
  /// **'The tasks behind it ({n})'**
  String needTasks(int n);

  /// No description provided for @needQuestion.
  ///
  /// In en, this message translates to:
  /// **'{name} asks:'**
  String needQuestion(String name);

  /// No description provided for @needAnswer.
  ///
  /// In en, this message translates to:
  /// **'Answer'**
  String get needAnswer;

  /// No description provided for @needRename.
  ///
  /// In en, this message translates to:
  /// **'Rename'**
  String get needRename;

  /// No description provided for @needRenamed.
  ///
  /// In en, this message translates to:
  /// **'Renamed.'**
  String get needRenamed;

  /// No description provided for @needTitleLabel.
  ///
  /// In en, this message translates to:
  /// **'Title'**
  String get needTitleLabel;

  /// No description provided for @needDrop.
  ///
  /// In en, this message translates to:
  /// **'Drop it'**
  String get needDrop;

  /// No description provided for @needDropTitle.
  ///
  /// In en, this message translates to:
  /// **'Drop “{title}”?'**
  String needDropTitle(String title);

  /// No description provided for @needDropBody.
  ///
  /// In en, this message translates to:
  /// **'Its unfinished tasks stop, and it shows as dropped.'**
  String get needDropBody;

  /// No description provided for @needDropped.
  ///
  /// In en, this message translates to:
  /// **'Dropped.'**
  String get needDropped;

  /// No description provided for @boardTodo.
  ///
  /// In en, this message translates to:
  /// **'To do'**
  String get boardTodo;

  /// No description provided for @allProjects.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get allProjects;

  /// No description provided for @noProject.
  ///
  /// In en, this message translates to:
  /// **'No project'**
  String get noProject;

  /// No description provided for @newCard.
  ///
  /// In en, this message translates to:
  /// **'New card'**
  String get newCard;

  /// No description provided for @cardTitle.
  ///
  /// In en, this message translates to:
  /// **'Title'**
  String get cardTitle;

  /// No description provided for @cardTitlePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'What you want, in a line'**
  String get cardTitlePlaceholder;

  /// No description provided for @cardDescription.
  ///
  /// In en, this message translates to:
  /// **'Description'**
  String get cardDescription;

  /// No description provided for @cardDescriptionHint.
  ///
  /// In en, this message translates to:
  /// **'Details, links, what done looks like. The bot that takes it reads all of it.'**
  String get cardDescriptionHint;

  /// No description provided for @cardAttachments.
  ///
  /// In en, this message translates to:
  /// **'Images and files'**
  String get cardAttachments;

  /// No description provided for @cardDescriptionPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Optional'**
  String get cardDescriptionPlaceholder;

  /// No description provided for @cardNoDescription.
  ///
  /// In en, this message translates to:
  /// **'No description.'**
  String get cardNoDescription;

  /// No description provided for @cardProject.
  ///
  /// In en, this message translates to:
  /// **'Project'**
  String get cardProject;

  /// No description provided for @cardAssignee.
  ///
  /// In en, this message translates to:
  /// **'Who takes it'**
  String get cardAssignee;

  /// No description provided for @cardToDispatcher.
  ///
  /// In en, this message translates to:
  /// **'{name} (the dispatcher decides)'**
  String cardToDispatcher(String name);

  /// No description provided for @cardDispatcherHint.
  ///
  /// In en, this message translates to:
  /// **'The dispatcher reads the card in its chat and hands it to the teammates who fit; their answers show there and on the card.'**
  String get cardDispatcherHint;

  /// No description provided for @cardDirectHint.
  ///
  /// In en, this message translates to:
  /// **'It goes straight to that bot as a task. Its answers show in the dispatcher\'s chat and on the card.'**
  String get cardDirectHint;

  /// No description provided for @cardLater.
  ///
  /// In en, this message translates to:
  /// **'Add to To do'**
  String get cardLater;

  /// No description provided for @cardStart.
  ///
  /// In en, this message translates to:
  /// **'Start'**
  String get cardStart;

  /// No description provided for @cardStarted.
  ///
  /// In en, this message translates to:
  /// **'Started.'**
  String get cardStarted;

  /// No description provided for @cardFiled.
  ///
  /// In en, this message translates to:
  /// **'Added to To do.'**
  String get cardFiled;

  /// No description provided for @cardNotStarted.
  ///
  /// In en, this message translates to:
  /// **'Filed, but it did not start: {reason}'**
  String cardNotStarted(String reason);

  /// No description provided for @cardMarkDone.
  ///
  /// In en, this message translates to:
  /// **'Mark done'**
  String get cardMarkDone;

  /// No description provided for @cardMarkedDone.
  ///
  /// In en, this message translates to:
  /// **'Marked done.'**
  String get cardMarkedDone;

  /// No description provided for @cardDoneTitle.
  ///
  /// In en, this message translates to:
  /// **'Mark “{title}” done?'**
  String cardDoneTitle(String title);

  /// No description provided for @cardDoneBody.
  ///
  /// In en, this message translates to:
  /// **'Its tasks still under way are closed as done, and their work stops.'**
  String get cardDoneBody;

  /// No description provided for @cardSaved.
  ///
  /// In en, this message translates to:
  /// **'Saved.'**
  String get cardSaved;

  /// No description provided for @cardMoved.
  ///
  /// In en, this message translates to:
  /// **'Moved.'**
  String get cardMoved;

  /// No description provided for @boardFiled.
  ///
  /// In en, this message translates to:
  /// **'Filed'**
  String get boardFiled;

  /// No description provided for @boardAnyTime.
  ///
  /// In en, this message translates to:
  /// **'Any time'**
  String get boardAnyTime;

  /// No description provided for @boardPeriodToday.
  ///
  /// In en, this message translates to:
  /// **'Today'**
  String get boardPeriodToday;

  /// No description provided for @boardPeriodWeek.
  ///
  /// In en, this message translates to:
  /// **'This week'**
  String get boardPeriodWeek;

  /// No description provided for @boardPeriodMonth.
  ///
  /// In en, this message translates to:
  /// **'This month'**
  String get boardPeriodMonth;

  /// No description provided for @boardPeriodLastMonth.
  ///
  /// In en, this message translates to:
  /// **'Last month'**
  String get boardPeriodLastMonth;

  /// No description provided for @boardPeriodCustom.
  ///
  /// In en, this message translates to:
  /// **'Custom'**
  String get boardPeriodCustom;

  /// No description provided for @boardSearch.
  ///
  /// In en, this message translates to:
  /// **'Search number, title or description'**
  String get boardSearch;

  /// No description provided for @boardClear.
  ///
  /// In en, this message translates to:
  /// **'Clear filters'**
  String get boardClear;

  /// No description provided for @boardMatches.
  ///
  /// In en, this message translates to:
  /// **'Matching cards: {n}'**
  String boardMatches(int n);

  /// No description provided for @boardNoMatches.
  ///
  /// In en, this message translates to:
  /// **'No card matches. Try other words or another period.'**
  String get boardNoMatches;

  /// No description provided for @boardArchivedCount.
  ///
  /// In en, this message translates to:
  /// **'Archived cards: {n}'**
  String boardArchivedCount(int n);

  /// No description provided for @boardArchivedEmpty.
  ///
  /// In en, this message translates to:
  /// **'Nothing archived yet. A card that is done or dropped can be archived from its page.'**
  String get boardArchivedEmpty;

  /// No description provided for @boardShowing.
  ///
  /// In en, this message translates to:
  /// **'Showing the {n} most recently changed cards.'**
  String boardShowing(int n);

  /// No description provided for @boardLoadMore.
  ///
  /// In en, this message translates to:
  /// **'Load more'**
  String get boardLoadMore;

  /// No description provided for @boardArchived.
  ///
  /// In en, this message translates to:
  /// **'Archived'**
  String get boardArchived;

  /// No description provided for @boardBack.
  ///
  /// In en, this message translates to:
  /// **'Back to the board'**
  String get boardBack;

  /// No description provided for @cardArchive.
  ///
  /// In en, this message translates to:
  /// **'Archive'**
  String get cardArchive;

  /// No description provided for @cardArchiveHint.
  ///
  /// In en, this message translates to:
  /// **'Take it off the board. It stays under Archived, where you can search for it, open it and restore it.'**
  String get cardArchiveHint;

  /// No description provided for @cardArchivedToast.
  ///
  /// In en, this message translates to:
  /// **'Archived. It is under Archived on the board.'**
  String get cardArchivedToast;

  /// No description provided for @cardArchived.
  ///
  /// In en, this message translates to:
  /// **'Archived'**
  String get cardArchived;

  /// No description provided for @cardRestore.
  ///
  /// In en, this message translates to:
  /// **'Restore'**
  String get cardRestore;

  /// No description provided for @cardRestored.
  ///
  /// In en, this message translates to:
  /// **'Back on the board.'**
  String get cardRestored;

  /// No description provided for @cardFiledWhen.
  ///
  /// In en, this message translates to:
  /// **'filed {when}'**
  String cardFiledWhen(String when);

  /// No description provided for @taskForRequest.
  ///
  /// In en, this message translates to:
  /// **'Its request'**
  String get taskForRequest;

  /// No description provided for @projectRepo.
  ///
  /// In en, this message translates to:
  /// **'GitHub repository'**
  String get projectRepo;

  /// No description provided for @projectRepoHint.
  ///
  /// In en, this message translates to:
  /// **'Issues from it (GitHub Issues app) are filed under this project. owner/repo, or its address (GitHub Enterprise too); leave it empty for none.'**
  String get projectRepoHint;

  /// No description provided for @projectRepoPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'owner/repo or https://github.example.com/owner/repo'**
  String get projectRepoPlaceholder;

  /// No description provided for @cardAfter.
  ///
  /// In en, this message translates to:
  /// **'Starts after'**
  String get cardAfter;

  /// No description provided for @cardAfterNone.
  ///
  /// In en, this message translates to:
  /// **'Nothing: now, or when I start it'**
  String get cardAfterNone;

  /// No description provided for @cardAfterHint.
  ///
  /// In en, this message translates to:
  /// **'It waits in To do and starts by itself once that card is done, with what it delivered.'**
  String get cardAfterHint;

  /// No description provided for @cardStartAfter.
  ///
  /// In en, this message translates to:
  /// **'Start after {ref}'**
  String cardStartAfter(String ref);

  /// No description provided for @cardQueued.
  ///
  /// In en, this message translates to:
  /// **'It starts once {ref} is done.'**
  String cardQueued(String ref);

  /// No description provided for @afterWaiting.
  ///
  /// In en, this message translates to:
  /// **'After {refs}'**
  String afterWaiting(String refs);

  /// No description provided for @afterStuck.
  ///
  /// In en, this message translates to:
  /// **'Waits for {refs}, which will not get done'**
  String afterStuck(String refs);

  /// No description provided for @afterHint.
  ///
  /// In en, this message translates to:
  /// **'It starts by itself once these are done, and reads what they delivered.'**
  String get afterHint;

  /// No description provided for @afterStuckHint.
  ///
  /// In en, this message translates to:
  /// **'One of them was dropped or did not get done: it will not start by itself. Start it, or wait for others.'**
  String get afterStuckHint;

  /// No description provided for @afterFailed.
  ///
  /// In en, this message translates to:
  /// **'Did not start: {reason}'**
  String afterFailed(String reason);

  /// No description provided for @afterFailedHint.
  ///
  /// In en, this message translates to:
  /// **'They are done, but it did not start: {reason}. Once that is fixed it starts by itself; or start it now.'**
  String afterFailedHint(String reason);

  /// No description provided for @afterNoneHint.
  ///
  /// In en, this message translates to:
  /// **'Make it start by itself once other cards are done.'**
  String get afterNoneHint;

  /// No description provided for @afterAdd.
  ///
  /// In en, this message translates to:
  /// **'Wait for a card…'**
  String get afterAdd;

  /// No description provided for @afterRemove.
  ///
  /// In en, this message translates to:
  /// **'Do not wait for it'**
  String get afterRemove;

  /// No description provided for @afterThenDispatcher.
  ///
  /// In en, this message translates to:
  /// **'Then to {name} (the dispatcher)'**
  String afterThenDispatcher(String name);

  /// No description provided for @afterThenBot.
  ///
  /// In en, this message translates to:
  /// **'Then to {name}'**
  String afterThenBot(String name);

  /// No description provided for @projects.
  ///
  /// In en, this message translates to:
  /// **'Projects'**
  String get projects;

  /// No description provided for @projectsIntro.
  ///
  /// In en, this message translates to:
  /// **'File cards under a project to number them (OPC-12), and to give their tasks a folder to work in and a brief to read.'**
  String get projectsIntro;

  /// No description provided for @projectsEmpty.
  ///
  /// In en, this message translates to:
  /// **'No projects yet.'**
  String get projectsEmpty;

  /// No description provided for @projectNew.
  ///
  /// In en, this message translates to:
  /// **'New project'**
  String get projectNew;

  /// No description provided for @projectEditTitle.
  ///
  /// In en, this message translates to:
  /// **'Edit {key}'**
  String projectEditTitle(String key);

  /// No description provided for @projectName.
  ///
  /// In en, this message translates to:
  /// **'Name'**
  String get projectName;

  /// No description provided for @projectKey.
  ///
  /// In en, this message translates to:
  /// **'Key'**
  String get projectKey;

  /// No description provided for @projectKeyAuto.
  ///
  /// In en, this message translates to:
  /// **'From the name'**
  String get projectKeyAuto;

  /// No description provided for @projectKeyHint.
  ///
  /// In en, this message translates to:
  /// **'Cards are numbered with it: OPC-1, OPC-2… 2–6 capital letters or digits.'**
  String get projectKeyHint;

  /// No description provided for @projectDir.
  ///
  /// In en, this message translates to:
  /// **'Folder'**
  String get projectDir;

  /// No description provided for @projectDirHint.
  ///
  /// In en, this message translates to:
  /// **'Its tasks work in this folder (Harness adds it as a workspace). Leave it empty for the Bots workspace.'**
  String get projectDirHint;

  /// No description provided for @projectNoDir.
  ///
  /// In en, this message translates to:
  /// **'No folder: its tasks work in the Bots workspace'**
  String get projectNoDir;

  /// No description provided for @projectBrief.
  ///
  /// In en, this message translates to:
  /// **'Brief'**
  String get projectBrief;

  /// No description provided for @projectBriefHint.
  ///
  /// In en, this message translates to:
  /// **'Every task of the project reads it: goals, conventions, links.'**
  String get projectBriefHint;

  /// No description provided for @projectBriefPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'What this project is, and how work on it is done'**
  String get projectBriefPlaceholder;

  /// No description provided for @projectSaved.
  ///
  /// In en, this message translates to:
  /// **'Project saved.'**
  String get projectSaved;

  /// No description provided for @projectRemove.
  ///
  /// In en, this message translates to:
  /// **'Remove project'**
  String get projectRemove;

  /// No description provided for @projectRemoveTitle.
  ///
  /// In en, this message translates to:
  /// **'Remove “{name}”?'**
  String projectRemoveTitle(String name);

  /// No description provided for @projectRemoveBody.
  ///
  /// In en, this message translates to:
  /// **'Its cards stay on the board, under no project, and lose their numbers. Tasks under way go on where they are.'**
  String get projectRemoveBody;

  /// No description provided for @projectRemoved.
  ///
  /// In en, this message translates to:
  /// **'Removed. {n} cards are under no project now.'**
  String projectRemoved(int n);

  /// No description provided for @tasks.
  ///
  /// In en, this message translates to:
  /// **'Tasks'**
  String get tasks;

  /// No description provided for @tasksSub.
  ///
  /// In en, this message translates to:
  /// **'Work your bots have taken on. Each task runs in its own conversation, so several move at once.'**
  String get tasksSub;

  /// No description provided for @tasksNeedsEmpty.
  ///
  /// In en, this message translates to:
  /// **'Nothing needs you right now.'**
  String get tasksNeedsEmpty;

  /// No description provided for @tasksProgress.
  ///
  /// In en, this message translates to:
  /// **'In progress'**
  String get tasksProgress;

  /// No description provided for @tasksProgressEmpty.
  ///
  /// In en, this message translates to:
  /// **'Nothing is in progress.'**
  String get tasksProgressEmpty;

  /// No description provided for @tasksDone.
  ///
  /// In en, this message translates to:
  /// **'Recently done'**
  String get tasksDone;

  /// No description provided for @tasksDoneEmpty.
  ///
  /// In en, this message translates to:
  /// **'Nothing finished yet.'**
  String get tasksDoneEmpty;

  /// No description provided for @tasksUnavailable.
  ///
  /// In en, this message translates to:
  /// **'Could not load the tasks.'**
  String get tasksUnavailable;

  /// No description provided for @tasksEmptyTitle.
  ///
  /// In en, this message translates to:
  /// **'No tasks yet'**
  String get tasksEmptyTitle;

  /// No description provided for @tasksEmptyBotTitle.
  ///
  /// In en, this message translates to:
  /// **'No tasks for {name} yet'**
  String tasksEmptyBotTitle(String name);

  /// No description provided for @tasksEmptyBody.
  ///
  /// In en, this message translates to:
  /// **'When the dispatcher hands work to a teammate, it shows up here as a task you can follow, answer and stop.'**
  String get tasksEmptyBody;

  /// No description provided for @allTasks.
  ///
  /// In en, this message translates to:
  /// **'All tasks'**
  String get allTasks;

  /// No description provided for @taskNoConversation.
  ///
  /// In en, this message translates to:
  /// **'It has not started yet.'**
  String get taskNoConversation;

  /// No description provided for @taskFactBot.
  ///
  /// In en, this message translates to:
  /// **'Bot'**
  String get taskFactBot;

  /// No description provided for @taskFactAsked.
  ///
  /// In en, this message translates to:
  /// **'Asked by'**
  String get taskFactAsked;

  /// No description provided for @taskFactFrom.
  ///
  /// In en, this message translates to:
  /// **'From'**
  String get taskFactFrom;

  /// No description provided for @taskFactUpdated.
  ///
  /// In en, this message translates to:
  /// **'Last update'**
  String get taskFactUpdated;

  /// No description provided for @taskRelated.
  ///
  /// In en, this message translates to:
  /// **'Related tasks'**
  String get taskRelated;

  /// No description provided for @taskParent.
  ///
  /// In en, this message translates to:
  /// **'Part of'**
  String get taskParent;

  /// No description provided for @taskChildren.
  ///
  /// In en, this message translates to:
  /// **'Sub-tasks ({n})'**
  String taskChildren(int n);

  /// No description provided for @taskUsage.
  ///
  /// In en, this message translates to:
  /// **'Usage'**
  String get taskUsage;

  /// No description provided for @taskNoUsage.
  ///
  /// In en, this message translates to:
  /// **'No model calls yet.'**
  String get taskNoUsage;

  /// No description provided for @save.
  ///
  /// In en, this message translates to:
  /// **'Save'**
  String get save;

  /// No description provided for @close.
  ///
  /// In en, this message translates to:
  /// **'Close'**
  String get close;

  /// No description provided for @allBots.
  ///
  /// In en, this message translates to:
  /// **'All bots'**
  String get allBots;

  /// No description provided for @filterBot.
  ///
  /// In en, this message translates to:
  /// **'Filter by bot'**
  String get filterBot;

  /// No description provided for @removeImage.
  ///
  /// In en, this message translates to:
  /// **'Remove this image'**
  String get removeImage;

  /// No description provided for @removeFile.
  ///
  /// In en, this message translates to:
  /// **'Remove this file'**
  String get removeFile;

  /// No description provided for @openConversation.
  ///
  /// In en, this message translates to:
  /// **'Open conversation'**
  String get openConversation;

  /// No description provided for @tileRuns.
  ///
  /// In en, this message translates to:
  /// **'Runs'**
  String get tileRuns;

  /// No description provided for @tileTokens.
  ///
  /// In en, this message translates to:
  /// **'Tokens'**
  String get tileTokens;

  /// No description provided for @tileCost.
  ///
  /// In en, this message translates to:
  /// **'Estimated cost'**
  String get tileCost;

  /// No description provided for @tileCalls.
  ///
  /// In en, this message translates to:
  /// **'Model calls'**
  String get tileCalls;

  /// No description provided for @chooseFolder.
  ///
  /// In en, this message translates to:
  /// **'Choose folder…'**
  String get chooseFolder;

  /// No description provided for @removedBot.
  ///
  /// In en, this message translates to:
  /// **'Removed bot'**
  String get removedBot;

  /// No description provided for @boardTodoEmpty.
  ///
  /// In en, this message translates to:
  /// **'Cards you file for later wait here. Long-press one to start it.'**
  String get boardTodoEmpty;

  /// No description provided for @cardAttachmentsHint.
  ///
  /// In en, this message translates to:
  /// **'Photos from this phone, or files on the computer (from the project\'s folder, or the dispatcher\'s without one). They go with the card when it starts.'**
  String get cardAttachmentsHint;

  /// No description provided for @boardPeriodPick.
  ///
  /// In en, this message translates to:
  /// **'Filed'**
  String get boardPeriodPick;

  /// No description provided for @boardDates.
  ///
  /// In en, this message translates to:
  /// **'{from} – {to}'**
  String boardDates(String from, String to);

  /// No description provided for @cardActions.
  ///
  /// In en, this message translates to:
  /// **'What to do with it'**
  String get cardActions;

  /// No description provided for @needMerge.
  ///
  /// In en, this message translates to:
  /// **'Merge into another card'**
  String get needMerge;

  /// No description provided for @needMergeHint.
  ///
  /// In en, this message translates to:
  /// **'This card\'s words and tasks join the one you pick, and this card goes away.'**
  String get needMergeHint;

  /// No description provided for @needMergePick.
  ///
  /// In en, this message translates to:
  /// **'Merge into which card?'**
  String get needMergePick;

  /// No description provided for @needMerged.
  ///
  /// In en, this message translates to:
  /// **'Merged.'**
  String get needMerged;

  /// No description provided for @needMergeTitle.
  ///
  /// In en, this message translates to:
  /// **'Merge “{title}” into {target}?'**
  String needMergeTitle(String target, String title);

  /// No description provided for @needMergeUnsupported.
  ///
  /// In en, this message translates to:
  /// **'This needs a newer Bots on the computer: update Bots, then try again.'**
  String get needMergeUnsupported;

  /// No description provided for @needMoveTo.
  ///
  /// In en, this message translates to:
  /// **'Move to a project'**
  String get needMoveTo;

  /// No description provided for @projectDirPhone.
  ///
  /// In en, this message translates to:
  /// **'Type the folder\'s full path on the computer (~/ works). Choosing a folder only works in the panel on the computer.'**
  String get projectDirPhone;

  /// No description provided for @openConversationPhone.
  ///
  /// In en, this message translates to:
  /// **'A task\'s conversation opens in Harness on the computer, not on the phone.'**
  String get openConversationPhone;

  /// No description provided for @taskOfCard.
  ///
  /// In en, this message translates to:
  /// **'Its card'**
  String get taskOfCard;

  /// No description provided for @taskCost.
  ///
  /// In en, this message translates to:
  /// **'{amount}'**
  String taskCost(String amount);

  /// No description provided for @taskTokensValue.
  ///
  /// In en, this message translates to:
  /// **'{tokens}'**
  String taskTokensValue(String tokens);

  /// No description provided for @cardOpenTask.
  ///
  /// In en, this message translates to:
  /// **'Open the task'**
  String get cardOpenTask;

  /// No description provided for @abilities.
  ///
  /// In en, this message translates to:
  /// **'Abilities'**
  String get abilities;

  /// No description provided for @abilitiesHint.
  ///
  /// In en, this message translates to:
  /// **'What {name} can do with the Harness’s built-in tools. Turning one off hides its tools from this bot only.'**
  String abilitiesHint(String name);

  /// No description provided for @abilitiesRouterHint.
  ///
  /// In en, this message translates to:
  /// **'What {name} can do with the Harness’s built-in tools. As the dispatcher it does not search the web, run commands, write files, use sub-agents, draw, make Office files or put question cards to you (a card holds every message after it until you answer); turn one back on below if it needs it.'**
  String abilitiesRouterHint(String name);

  /// No description provided for @add.
  ///
  /// In en, this message translates to:
  /// **'Add'**
  String get add;

  /// No description provided for @addApp.
  ///
  /// In en, this message translates to:
  /// **'Add app'**
  String get addApp;

  /// No description provided for @added.
  ///
  /// In en, this message translates to:
  /// **'Added'**
  String get added;

  /// No description provided for @addedN.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{Added 1 skill.} other{Added {n} skills.}}'**
  String addedN(int n);

  /// No description provided for @addEndpoint.
  ///
  /// In en, this message translates to:
  /// **'Add endpoint'**
  String get addEndpoint;

  /// No description provided for @addFromHarness.
  ///
  /// In en, this message translates to:
  /// **'Add from Harness'**
  String get addFromHarness;

  /// No description provided for @addN.
  ///
  /// In en, this message translates to:
  /// **'Add {n}'**
  String addN(int n);

  /// No description provided for @addNamedApp.
  ///
  /// In en, this message translates to:
  /// **'Add {name}'**
  String addNamedApp(String name);

  /// No description provided for @addNote.
  ///
  /// In en, this message translates to:
  /// **'Add a note…'**
  String get addNote;

  /// No description provided for @addNoteShort.
  ///
  /// In en, this message translates to:
  /// **'Add note'**
  String get addNoteShort;

  /// No description provided for @addSkill.
  ///
  /// In en, this message translates to:
  /// **'Add skill'**
  String get addSkill;

  /// No description provided for @allApps.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get allApps;

  /// No description provided for @appAdded.
  ///
  /// In en, this message translates to:
  /// **'{name} added.'**
  String appAdded(String name);

  /// No description provided for @appArgs.
  ///
  /// In en, this message translates to:
  /// **'Arguments'**
  String get appArgs;

  /// No description provided for @appCommand.
  ///
  /// In en, this message translates to:
  /// **'Command'**
  String get appCommand;

  /// No description provided for @appConnected.
  ///
  /// In en, this message translates to:
  /// **'{name} connected'**
  String appConnected(String name);

  /// No description provided for @appDisconnected.
  ///
  /// In en, this message translates to:
  /// **'{name} disconnected'**
  String appDisconnected(String name);

  /// No description provided for @appEnv.
  ///
  /// In en, this message translates to:
  /// **'Environment variables'**
  String get appEnv;

  /// No description provided for @appEnvHint.
  ///
  /// In en, this message translates to:
  /// **'One KEY=value per line.'**
  String get appEnvHint;

  /// No description provided for @appGallery.
  ///
  /// In en, this message translates to:
  /// **'App gallery'**
  String get appGallery;

  /// No description provided for @appGone.
  ///
  /// In en, this message translates to:
  /// **'This app is no longer here.'**
  String get appGone;

  /// No description provided for @appHeaders.
  ///
  /// In en, this message translates to:
  /// **'Headers'**
  String get appHeaders;

  /// No description provided for @appName.
  ///
  /// In en, this message translates to:
  /// **'Display name'**
  String get appName;

  /// No description provided for @appNameHint.
  ///
  /// In en, this message translates to:
  /// **'Tells two apps of one kind apart, such as two GitHub accounts.'**
  String get appNameHint;

  /// No description provided for @appRemoved.
  ///
  /// In en, this message translates to:
  /// **'App removed.'**
  String get appRemoved;

  /// No description provided for @appSaved.
  ///
  /// In en, this message translates to:
  /// **'App saved.'**
  String get appSaved;

  /// No description provided for @appSettings.
  ///
  /// In en, this message translates to:
  /// **'Settings'**
  String get appSettings;

  /// No description provided for @appsFull.
  ///
  /// In en, this message translates to:
  /// **'This bot has as many apps as it can take. Disconnect one first.'**
  String get appsFull;

  /// No description provided for @appsNote.
  ///
  /// In en, this message translates to:
  /// **'Changes apply the next time the conversation of a bot that uses it starts.'**
  String get appsNote;

  /// No description provided for @appsSub.
  ///
  /// In en, this message translates to:
  /// **'Shared by the whole team: add an app and fill in its key once, then connect it to the bots that use it.'**
  String get appsSub;

  /// No description provided for @appsTitle.
  ///
  /// In en, this message translates to:
  /// **'Apps'**
  String get appsTitle;

  /// No description provided for @appsWithIssues.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{1 app needs attention} other{{n} apps need attention}}'**
  String appsWithIssues(int n);

  /// No description provided for @appTaken.
  ///
  /// In en, this message translates to:
  /// **'Already connected to {name}: a chat app connects to one bot.'**
  String appTaken(String name);

  /// No description provided for @atTime.
  ///
  /// In en, this message translates to:
  /// **'At'**
  String get atTime;

  /// No description provided for @autoApprove.
  ///
  /// In en, this message translates to:
  /// **'Approvals'**
  String get autoApprove;

  /// No description provided for @autoApproveHint.
  ///
  /// In en, this message translates to:
  /// **'What happens when {name}’s tools need your approval (writing files outside the workspace, running commands outside the sandbox).'**
  String autoApproveHint(String name);

  /// No description provided for @autoApproveOff.
  ///
  /// In en, this message translates to:
  /// **'Off: these tool calls wait for you to allow them in the conversation or here. Turn it on only for trusted automation (schedules, batch work) that has to run unattended.'**
  String get autoApproveOff;

  /// No description provided for @autoApproveOn.
  ///
  /// In en, this message translates to:
  /// **'Every tool call {name} would have asked you about runs straight away: in its conversation, its threads and the tasks it takes, open ones included. Messages from chat apps and GitHub issues reach these conversations too, and what they say could get it to change files outside the workspace or read your credentials. Turn it on only for a bot you would hand this computer to. Turned off, it asks again from the next call.'**
  String autoApproveOn(String name);

  /// No description provided for @autoApproveSwitch.
  ///
  /// In en, this message translates to:
  /// **'Approve tool calls automatically'**
  String get autoApproveSwitch;

  /// No description provided for @autoApproveTurnOn.
  ///
  /// In en, this message translates to:
  /// **'Turn on'**
  String get autoApproveTurnOn;

  /// No description provided for @avatarFromPhotos.
  ///
  /// In en, this message translates to:
  /// **'Choose a photo'**
  String get avatarFromPhotos;

  /// No description provided for @avatarGenerate.
  ///
  /// In en, this message translates to:
  /// **'Draw with AI'**
  String get avatarGenerate;

  /// No description provided for @avatarGenerated.
  ///
  /// In en, this message translates to:
  /// **'New avatar drawn.'**
  String get avatarGenerated;

  /// No description provided for @avatarGenFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not generate the avatar: {reason}'**
  String avatarGenFailed(String reason);

  /// No description provided for @avatarLetters.
  ///
  /// In en, this message translates to:
  /// **'Letters'**
  String get avatarLetters;

  /// No description provided for @avatarLettersHint.
  ///
  /// In en, this message translates to:
  /// **'Up to 2. Empty uses “{letters}” from the name.'**
  String avatarLettersHint(String letters);

  /// No description provided for @avatarSaved.
  ///
  /// In en, this message translates to:
  /// **'Avatar updated.'**
  String get avatarSaved;

  /// No description provided for @avatarSize.
  ///
  /// In en, this message translates to:
  /// **'The image is larger than 2 MB.'**
  String get avatarSize;

  /// No description provided for @botBio.
  ///
  /// In en, this message translates to:
  /// **'Bio'**
  String get botBio;

  /// No description provided for @botBioHint.
  ///
  /// In en, this message translates to:
  /// **'One line on what it is good at. Other bots see it when they hand out work.'**
  String get botBioHint;

  /// No description provided for @botBioPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'e.g. Digs into questions and reports back with sources.'**
  String get botBioPlaceholder;

  /// No description provided for @botCreated.
  ///
  /// In en, this message translates to:
  /// **'{name} created.'**
  String botCreated(String name);

  /// No description provided for @botDeleted.
  ///
  /// In en, this message translates to:
  /// **'{name} deleted.'**
  String botDeleted(String name);

  /// No description provided for @botGone.
  ///
  /// In en, this message translates to:
  /// **'This bot is no longer here.'**
  String get botGone;

  /// No description provided for @botHandle.
  ///
  /// In en, this message translates to:
  /// **'Handle'**
  String get botHandle;

  /// No description provided for @botHandleHint.
  ///
  /// In en, this message translates to:
  /// **'Lowercase letters, digits and dashes. You and other bots @mention it with this.'**
  String get botHandleHint;

  /// No description provided for @botHandleInvalid.
  ///
  /// In en, this message translates to:
  /// **'A handle is up to 32 lowercase letters, digits and dashes, starting with a letter or digit.'**
  String get botHandleInvalid;

  /// No description provided for @botHandleTaken.
  ///
  /// In en, this message translates to:
  /// **'Another bot already has this handle.'**
  String get botHandleTaken;

  /// No description provided for @botMessagesFull.
  ///
  /// In en, this message translates to:
  /// **'Full'**
  String get botMessagesFull;

  /// No description provided for @botMessagesLine.
  ///
  /// In en, this message translates to:
  /// **'One line'**
  String get botMessagesLine;

  /// No description provided for @botMessagesShort.
  ///
  /// In en, this message translates to:
  /// **'Short'**
  String get botMessagesShort;

  /// No description provided for @botModel.
  ///
  /// In en, this message translates to:
  /// **'Model'**
  String get botModel;

  /// No description provided for @botName.
  ///
  /// In en, this message translates to:
  /// **'Name'**
  String get botName;

  /// No description provided for @botNameNeeded.
  ///
  /// In en, this message translates to:
  /// **'Give it a name.'**
  String get botNameNeeded;

  /// No description provided for @botNamePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'e.g. Ada'**
  String get botNamePlaceholder;

  /// No description provided for @botPersona.
  ///
  /// In en, this message translates to:
  /// **'Persona'**
  String get botPersona;

  /// No description provided for @botPersonaEmpty.
  ///
  /// In en, this message translates to:
  /// **'Not written yet'**
  String get botPersonaEmpty;

  /// No description provided for @botPersonaHint.
  ///
  /// In en, this message translates to:
  /// **'Who it is and how it works. It reads this at the start of every conversation.'**
  String get botPersonaHint;

  /// No description provided for @botPersonaPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'You are …'**
  String get botPersonaPlaceholder;

  /// No description provided for @botSkills.
  ///
  /// In en, this message translates to:
  /// **'Skills'**
  String get botSkills;

  /// No description provided for @botsMemory.
  ///
  /// In en, this message translates to:
  /// **'Bots'**
  String get botsMemory;

  /// No description provided for @botsOwnModel.
  ///
  /// In en, this message translates to:
  /// **'each bot’s own model'**
  String get botsOwnModel;

  /// No description provided for @browse.
  ///
  /// In en, this message translates to:
  /// **'Browse'**
  String get browse;

  /// No description provided for @byBot.
  ///
  /// In en, this message translates to:
  /// **'By bot'**
  String get byBot;

  /// No description provided for @byKind.
  ///
  /// In en, this message translates to:
  /// **'By kind of work'**
  String get byKind;

  /// No description provided for @byModel.
  ///
  /// In en, this message translates to:
  /// **'By model'**
  String get byModel;

  /// No description provided for @bySchedule.
  ///
  /// In en, this message translates to:
  /// **'Scheduled tasks'**
  String get bySchedule;

  /// No description provided for @byTask.
  ///
  /// In en, this message translates to:
  /// **'By task'**
  String get byTask;

  /// No description provided for @callsN.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{1 call} other{{n} calls}}'**
  String callsN(int n);

  /// No description provided for @channelConnected.
  ///
  /// In en, this message translates to:
  /// **'Online as {handle}'**
  String channelConnected(String handle);

  /// No description provided for @channelConnecting.
  ///
  /// In en, this message translates to:
  /// **'Going online…'**
  String get channelConnecting;

  /// No description provided for @channelError.
  ///
  /// In en, this message translates to:
  /// **'Offline'**
  String get channelError;

  /// No description provided for @channelHow.
  ///
  /// In en, this message translates to:
  /// **'Connect it to your dispatcher. Once it is online, pair yourself with the one-time code on the dispatcher’s Connections tab; then message the bot in {app} to hand out work, and the replies come back to the chat.'**
  String channelHow(String app);

  /// No description provided for @channelHowGithub.
  ///
  /// In en, this message translates to:
  /// **'Connect it to your dispatcher, with a token and the repositories to watch. Nothing to pair: put the label on an issue to hand it to the team.'**
  String get channelHowGithub;

  /// No description provided for @channelIgnoredN.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{Ignored 1 message from someone not paired} other{Ignored {n} messages from people not paired}}'**
  String channelIgnoredN(int n);

  /// No description provided for @channelMissing.
  ///
  /// In en, this message translates to:
  /// **'It goes online once its bot token is filled in.'**
  String get channelMissing;

  /// No description provided for @channelOff.
  ///
  /// In en, this message translates to:
  /// **'Off.'**
  String get channelOff;

  /// No description provided for @channelOnline.
  ///
  /// In en, this message translates to:
  /// **'Online'**
  String get channelOnline;

  /// No description provided for @channelPrivate.
  ///
  /// In en, this message translates to:
  /// **'Only paired people reach the team. Anyone else is ignored (at most a one-line \"this bot is private\" a day). In a group the bot only answers when @mentioned or replied to.'**
  String get channelPrivate;

  /// No description provided for @channelSchedules.
  ///
  /// In en, this message translates to:
  /// **'Scheduled reports also go to {name} in {app}'**
  String channelSchedules(String app, String name);

  /// No description provided for @chatChannels.
  ///
  /// In en, this message translates to:
  /// **'Chat apps'**
  String get chatChannels;

  /// No description provided for @clear.
  ///
  /// In en, this message translates to:
  /// **'Clear'**
  String get clear;

  /// No description provided for @codeExpires.
  ///
  /// In en, this message translates to:
  /// **'expires {when}'**
  String codeExpires(String when);

  /// No description provided for @connectionsHint.
  ///
  /// In en, this message translates to:
  /// **'Apps {name} can use. An app is added once for the whole team, then connected to the bots that use it.'**
  String connectionsHint(String name);

  /// No description provided for @connectToBots.
  ///
  /// In en, this message translates to:
  /// **'Connect to these bots'**
  String get connectToBots;

  /// No description provided for @connectToBotsHint.
  ///
  /// In en, this message translates to:
  /// **'A bot ticked here can use it from the next time its conversation starts.'**
  String get connectToBotsHint;

  /// No description provided for @connectToOneBot.
  ///
  /// In en, this message translates to:
  /// **'Connect to this bot (a chat app is one bot)'**
  String get connectToOneBot;

  /// No description provided for @createBot.
  ///
  /// In en, this message translates to:
  /// **'Create bot'**
  String get createBot;

  /// No description provided for @createTeam.
  ///
  /// In en, this message translates to:
  /// **'Create'**
  String get createTeam;

  /// No description provided for @cronExpr.
  ///
  /// In en, this message translates to:
  /// **'Cron expression'**
  String get cronExpr;

  /// No description provided for @cronHint.
  ///
  /// In en, this message translates to:
  /// **'Five fields: minute hour day month weekday.'**
  String get cronHint;

  /// No description provided for @delete.
  ///
  /// In en, this message translates to:
  /// **'Delete'**
  String get delete;

  /// No description provided for @deleteBot.
  ///
  /// In en, this message translates to:
  /// **'Delete bot'**
  String get deleteBot;

  /// No description provided for @deleteBotBody.
  ///
  /// In en, this message translates to:
  /// **'This removes {name}, its skills, apps and scheduled tasks, and archives its conversation. This cannot be undone.'**
  String deleteBotBody(String name);

  /// No description provided for @deleteBotTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete {name}?'**
  String deleteBotTitle(String name);

  /// No description provided for @deleteNote.
  ///
  /// In en, this message translates to:
  /// **'Delete note'**
  String get deleteNote;

  /// No description provided for @deleteNoteTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete this note?'**
  String get deleteNoteTitle;

  /// No description provided for @deleteScheduleBody.
  ///
  /// In en, this message translates to:
  /// **'It will not run again.'**
  String get deleteScheduleBody;

  /// No description provided for @deleteScheduleTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete “{title}”?'**
  String deleteScheduleTitle(String title);

  /// No description provided for @deleteSkillBody.
  ///
  /// In en, this message translates to:
  /// **'The bot stops using these instructions.'**
  String get deleteSkillBody;

  /// No description provided for @deleteSkillTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete the skill “{name}”?'**
  String deleteSkillTitle(String name);

  /// No description provided for @deleteTeam.
  ///
  /// In en, this message translates to:
  /// **'Delete team'**
  String get deleteTeam;

  /// No description provided for @deleteTeamBody.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{Its bot stays, but no longer belongs to a team.} other{Its {n} bots stay, but no longer belong to a team, and its lead no longer leads.}}'**
  String deleteTeamBody(int n);

  /// No description provided for @deleteTeamTitle.
  ///
  /// In en, this message translates to:
  /// **'Delete “{team}”?'**
  String deleteTeamTitle(String team);

  /// No description provided for @deskTasks.
  ///
  /// In en, this message translates to:
  /// **'Routines for the dispatcher'**
  String get deskTasks;

  /// No description provided for @deskTasksHint.
  ///
  /// In en, this message translates to:
  /// **'Added to your dispatcher as scheduled tasks.'**
  String get deskTasksHint;

  /// No description provided for @digests.
  ///
  /// In en, this message translates to:
  /// **'Daily digests'**
  String get digests;

  /// No description provided for @digestsHint.
  ///
  /// In en, this message translates to:
  /// **'Each day the team’s work is written up; every bot reads the latest one.'**
  String get digestsHint;

  /// No description provided for @disconnect.
  ///
  /// In en, this message translates to:
  /// **'Stop using'**
  String get disconnect;

  /// No description provided for @dispatcherHint.
  ///
  /// In en, this message translates to:
  /// **'The dispatcher takes your requests and hands the work to the other bots.'**
  String get dispatcherHint;

  /// No description provided for @docs.
  ///
  /// In en, this message translates to:
  /// **'Docs'**
  String get docs;

  /// No description provided for @dreamDaily.
  ///
  /// In en, this message translates to:
  /// **'every day at {time}'**
  String dreamDaily(String time);

  /// No description provided for @dreamDigest.
  ///
  /// In en, this message translates to:
  /// **' and wrote the digest'**
  String get dreamDigest;

  /// No description provided for @dreamDone.
  ///
  /// In en, this message translates to:
  /// **'Consolidated {bots} bots{digest}'**
  String dreamDone(int bots, String digest);

  /// No description provided for @dreaming.
  ///
  /// In en, this message translates to:
  /// **'Consolidating…'**
  String get dreaming;

  /// No description provided for @dreamNow.
  ///
  /// In en, this message translates to:
  /// **'Consolidate now'**
  String get dreamNow;

  /// No description provided for @dreamOff.
  ///
  /// In en, this message translates to:
  /// **'Daily consolidation is off.'**
  String get dreamOff;

  /// No description provided for @dreamPartly.
  ///
  /// In en, this message translates to:
  /// **'Consolidation finished with a problem: {reason}'**
  String dreamPartly(String reason);

  /// No description provided for @dreamTimeLabel.
  ///
  /// In en, this message translates to:
  /// **'Time of day'**
  String get dreamTimeLabel;

  /// No description provided for @editEndpoint.
  ///
  /// In en, this message translates to:
  /// **'Edit endpoint'**
  String get editEndpoint;

  /// No description provided for @editNote.
  ///
  /// In en, this message translates to:
  /// **'Edit note'**
  String get editNote;

  /// No description provided for @editSchedule.
  ///
  /// In en, this message translates to:
  /// **'Edit schedule'**
  String get editSchedule;

  /// No description provided for @editSkill.
  ///
  /// In en, this message translates to:
  /// **'Edit skill'**
  String get editSkill;

  /// No description provided for @editTeamTitle.
  ///
  /// In en, this message translates to:
  /// **'Edit “{team}”'**
  String editTeamTitle(String team);

  /// No description provided for @effortDefault.
  ///
  /// In en, this message translates to:
  /// **'default'**
  String get effortDefault;

  /// No description provided for @endpoints.
  ///
  /// In en, this message translates to:
  /// **'Your endpoints'**
  String get endpoints;

  /// No description provided for @epApi.
  ///
  /// In en, this message translates to:
  /// **'API'**
  String get epApi;

  /// No description provided for @epBase.
  ///
  /// In en, this message translates to:
  /// **'Base URL'**
  String get epBase;

  /// No description provided for @epKey.
  ///
  /// In en, this message translates to:
  /// **'API key'**
  String get epKey;

  /// No description provided for @epKeyHint.
  ///
  /// In en, this message translates to:
  /// **'Kept in the Harness credential store and never shown again. Any text for a local server that needs none.'**
  String get epKeyHint;

  /// No description provided for @epKeyKeep.
  ///
  /// In en, this message translates to:
  /// **'Leave empty to keep the saved key'**
  String get epKeyKeep;

  /// No description provided for @epModels.
  ///
  /// In en, this message translates to:
  /// **'Models'**
  String get epModels;

  /// No description provided for @epModelsHint.
  ///
  /// In en, this message translates to:
  /// **'One model id per line, or fetch the list from the endpoint and tick the ones you want.'**
  String get epModelsHint;

  /// No description provided for @epName.
  ///
  /// In en, this message translates to:
  /// **'Name'**
  String get epName;

  /// No description provided for @epRemoveConfirm.
  ///
  /// In en, this message translates to:
  /// **'Remove it? Bots on it go back to the default.'**
  String get epRemoveConfirm;

  /// No description provided for @epRemoved.
  ///
  /// In en, this message translates to:
  /// **'Endpoint removed'**
  String get epRemoved;

  /// No description provided for @epSaved.
  ///
  /// In en, this message translates to:
  /// **'Endpoint saved'**
  String get epSaved;

  /// No description provided for @errAt.
  ///
  /// In en, this message translates to:
  /// **'Pick a date and time.'**
  String get errAt;

  /// No description provided for @errCron.
  ///
  /// In en, this message translates to:
  /// **'A cron expression has five fields.'**
  String get errCron;

  /// No description provided for @errEvery.
  ///
  /// In en, this message translates to:
  /// **'Use an interval of at least one minute.'**
  String get errEvery;

  /// No description provided for @errTime.
  ///
  /// In en, this message translates to:
  /// **'Pick a time.'**
  String get errTime;

  /// No description provided for @errTitlePrompt.
  ///
  /// In en, this message translates to:
  /// **'Give it a title and an instruction.'**
  String get errTitlePrompt;

  /// No description provided for @errWeekdays.
  ///
  /// In en, this message translates to:
  /// **'Pick at least one weekday.'**
  String get errWeekdays;

  /// No description provided for @every.
  ///
  /// In en, this message translates to:
  /// **'Every'**
  String get every;

  /// No description provided for @everyDay.
  ///
  /// In en, this message translates to:
  /// **'Every day'**
  String get everyDay;

  /// No description provided for @featured.
  ///
  /// In en, this message translates to:
  /// **'Featured'**
  String get featured;

  /// No description provided for @fetchedN.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{1 model found} other{{n} models found}}'**
  String fetchedN(int n);

  /// No description provided for @fetching.
  ///
  /// In en, this message translates to:
  /// **'Fetching…'**
  String get fetching;

  /// No description provided for @fetchModels.
  ///
  /// In en, this message translates to:
  /// **'Fetch models'**
  String get fetchModels;

  /// No description provided for @fieldsRequired.
  ///
  /// In en, this message translates to:
  /// **'Fill in the fields marked *.'**
  String get fieldsRequired;

  /// No description provided for @filterModels.
  ///
  /// In en, this message translates to:
  /// **'Filter models'**
  String get filterModels;

  /// No description provided for @foundSkills.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{1 skill} other{{n} skills}}'**
  String foundSkills(int n);

  /// No description provided for @generateStyleHint.
  ///
  /// In en, this message translates to:
  /// **'Optional style notes — the picture is drawn from the bot’s name, bio and persona.'**
  String get generateStyleHint;

  /// No description provided for @generateStylePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'e.g. watercolour fox, flat icon, pixel art'**
  String get generateStylePlaceholder;

  /// No description provided for @generatingAvatar.
  ///
  /// In en, this message translates to:
  /// **'Generating… (up to a minute)'**
  String get generatingAvatar;

  /// No description provided for @getKey.
  ///
  /// In en, this message translates to:
  /// **'Get key'**
  String get getKey;

  /// No description provided for @githubFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not read that repository.'**
  String get githubFailed;

  /// No description provided for @githubNote.
  ///
  /// In en, this message translates to:
  /// **'The whole skill folder is copied, scripts included.'**
  String get githubNote;

  /// No description provided for @githubPickerTitle.
  ///
  /// In en, this message translates to:
  /// **'Import skills from GitHub'**
  String get githubPickerTitle;

  /// No description provided for @harnessPickerNote.
  ///
  /// In en, this message translates to:
  /// **'Linked by name, never copied: they stay up to date.'**
  String get harnessPickerNote;

  /// No description provided for @harnessPickerTitle.
  ///
  /// In en, this message translates to:
  /// **'Add skills from this Harness'**
  String get harnessPickerTitle;

  /// No description provided for @hideSecret.
  ///
  /// In en, this message translates to:
  /// **'Hide'**
  String get hideSecret;

  /// No description provided for @hire.
  ///
  /// In en, this message translates to:
  /// **'Hire'**
  String get hire;

  /// No description provided for @hired.
  ///
  /// In en, this message translates to:
  /// **'Hired'**
  String get hired;

  /// No description provided for @hiredBody.
  ///
  /// In en, this message translates to:
  /// **'Its bots are on the Chat tab.'**
  String get hiredBody;

  /// No description provided for @hiredTitle.
  ///
  /// In en, this message translates to:
  /// **'{name} is ready'**
  String hiredTitle(String name);

  /// No description provided for @hireNote.
  ///
  /// In en, this message translates to:
  /// **'Skills are imported from GitHub. Apps that need a key are added and wait for you to fill it in.'**
  String get hireNote;

  /// No description provided for @hireSkipped.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{1 thing was not set up:} other{{n} things were not set up:}}'**
  String hireSkipped(int n);

  /// No description provided for @hireTeam.
  ///
  /// In en, this message translates to:
  /// **'Hire a team'**
  String get hireTeam;

  /// No description provided for @hireTeamHint.
  ///
  /// In en, this message translates to:
  /// **'A team ready for a kind of work: bots with their skills, apps and routines.'**
  String get hireTeamHint;

  /// No description provided for @hiring.
  ///
  /// In en, this message translates to:
  /// **'Building your team… (importing skills from GitHub)'**
  String get hiring;

  /// No description provided for @hours.
  ///
  /// In en, this message translates to:
  /// **'hours'**
  String get hours;

  /// No description provided for @hoursN.
  ///
  /// In en, this message translates to:
  /// **'{n} h'**
  String hoursN(String n);

  /// No description provided for @imageGenMissing.
  ///
  /// In en, this message translates to:
  /// **'Install the Images plugin to generate avatars with AI (one click under Apps → Featured).'**
  String get imageGenMissing;

  /// No description provided for @importAction.
  ///
  /// In en, this message translates to:
  /// **'Import'**
  String get importAction;

  /// No description provided for @importedN.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{Imported 1 skill.} other{Imported {n} skills.}}'**
  String importedN(int n);

  /// No description provided for @importFailed.
  ///
  /// In en, this message translates to:
  /// **'Import failed.'**
  String get importFailed;

  /// No description provided for @importGithub.
  ///
  /// In en, this message translates to:
  /// **'Import from GitHub'**
  String get importGithub;

  /// No description provided for @importN.
  ///
  /// In en, this message translates to:
  /// **'Import {n}'**
  String importN(int n);

  /// No description provided for @inDay.
  ///
  /// In en, this message translates to:
  /// **'in {n} d'**
  String inDay(int n);

  /// No description provided for @inHour.
  ///
  /// In en, this message translates to:
  /// **'in {n} h'**
  String inHour(int n);

  /// No description provided for @inMin.
  ///
  /// In en, this message translates to:
  /// **'in {n} min'**
  String inMin(int n);

  /// No description provided for @inMoment.
  ///
  /// In en, this message translates to:
  /// **'in a moment'**
  String get inMoment;

  /// No description provided for @inviteDiscord.
  ///
  /// In en, this message translates to:
  /// **'Invite the bot to a server you are in (needed before you can DM it)'**
  String get inviteDiscord;

  /// No description provided for @keyMissing.
  ///
  /// In en, this message translates to:
  /// **'no key'**
  String get keyMissing;

  /// No description provided for @keySet.
  ///
  /// In en, this message translates to:
  /// **'key saved'**
  String get keySet;

  /// No description provided for @kickoffOffer.
  ///
  /// In en, this message translates to:
  /// **'The team is ready. Send this to the dispatcher to get started:'**
  String get kickoffOffer;

  /// No description provided for @lastDream.
  ///
  /// In en, this message translates to:
  /// **'Last consolidated {when}'**
  String lastDream(String when);

  /// No description provided for @lastRun.
  ///
  /// In en, this message translates to:
  /// **'Last ran {when}'**
  String lastRun(String when);

  /// No description provided for @later.
  ///
  /// In en, this message translates to:
  /// **'Later'**
  String get later;

  /// No description provided for @leadsTeam.
  ///
  /// In en, this message translates to:
  /// **'Leads {team}'**
  String leadsTeam(String team);

  /// No description provided for @leadsTeamOff.
  ///
  /// In en, this message translates to:
  /// **'Make it the lead of {team}: the dispatcher hands the team’s work to it, and it shares the work out. With no lead, the dispatcher hands work to each member directly.'**
  String leadsTeamOff(String team);

  /// No description provided for @leadsTeamOn.
  ///
  /// In en, this message translates to:
  /// **'The dispatcher hands {team}’s work to it; it splits it up and shares it out.'**
  String leadsTeamOn(String team);

  /// No description provided for @leadsTeamOther.
  ///
  /// In en, this message translates to:
  /// **'{name} leads {team} now. Turn this on to have this bot lead it instead.'**
  String leadsTeamOther(String name, String team);

  /// No description provided for @letBotWrite.
  ///
  /// In en, this message translates to:
  /// **'Let the bot write it'**
  String get letBotWrite;

  /// No description provided for @loadFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not load.'**
  String get loadFailed;

  /// No description provided for @loginConnected.
  ///
  /// In en, this message translates to:
  /// **'In use · kept in sync with {name}'**
  String loginConnected(String name);

  /// No description provided for @loginNotFound.
  ///
  /// In en, this message translates to:
  /// **'Not signed in on this computer.'**
  String get loginNotFound;

  /// No description provided for @loginReady.
  ///
  /// In en, this message translates to:
  /// **'{name} is ready: pick its models in a bot’s profile'**
  String loginReady(String name);

  /// No description provided for @loginReasonHarness.
  ///
  /// In en, this message translates to:
  /// **'This Harness cannot use it yet.'**
  String get loginReasonHarness;

  /// No description provided for @loginReasonSignin.
  ///
  /// In en, this message translates to:
  /// **'Sign in from Harness Settings → Models instead.'**
  String get loginReasonSignin;

  /// No description provided for @loginReasonTerms.
  ///
  /// In en, this message translates to:
  /// **'Not offered: Anthropic allows a Claude subscription only in Claude Code and claude.ai. Add Claude as an endpoint with an API key instead.'**
  String get loginReasonTerms;

  /// No description provided for @logins.
  ///
  /// In en, this message translates to:
  /// **'Logins on this computer'**
  String get logins;

  /// No description provided for @loginsHint.
  ///
  /// In en, this message translates to:
  /// **'Subscriptions other agents on this Mac are signed in to.'**
  String get loginsHint;

  /// No description provided for @manageApps.
  ///
  /// In en, this message translates to:
  /// **'All apps'**
  String get manageApps;

  /// No description provided for @memory.
  ///
  /// In en, this message translates to:
  /// **'Memory'**
  String get memory;

  /// No description provided for @memoryHint.
  ///
  /// In en, this message translates to:
  /// **'Notes kept across conversations and topics. {name} writes them itself, after every task and whenever you ask it to remember something; edit them here. Pinned notes are never changed by the automatic passes.'**
  String memoryHint(String name);

  /// No description provided for @memoryOf.
  ///
  /// In en, this message translates to:
  /// **'What {name} remembers'**
  String memoryOf(String name);

  /// No description provided for @minutes.
  ///
  /// In en, this message translates to:
  /// **'minutes'**
  String get minutes;

  /// No description provided for @modeAt.
  ///
  /// In en, this message translates to:
  /// **'Once'**
  String get modeAt;

  /// No description provided for @modeCron.
  ///
  /// In en, this message translates to:
  /// **'Custom (cron)'**
  String get modeCron;

  /// No description provided for @modeDaily.
  ///
  /// In en, this message translates to:
  /// **'Daily'**
  String get modeDaily;

  /// No description provided for @modeEvery.
  ///
  /// In en, this message translates to:
  /// **'Every…'**
  String get modeEvery;

  /// No description provided for @modelContext.
  ///
  /// In en, this message translates to:
  /// **'context window {k} tokens'**
  String modelContext(String k);

  /// No description provided for @modelDefault.
  ///
  /// In en, this message translates to:
  /// **'Default (DSH setting)'**
  String get modelDefault;

  /// No description provided for @modelDefaultIs.
  ///
  /// In en, this message translates to:
  /// **'Harness default ({model})'**
  String modelDefaultIs(String model);

  /// No description provided for @modelNotListed.
  ///
  /// In en, this message translates to:
  /// **'Not in this Harness’s model list'**
  String get modelNotListed;

  /// No description provided for @modelSources.
  ///
  /// In en, this message translates to:
  /// **'Model sources'**
  String get modelSources;

  /// No description provided for @modeWeekly.
  ///
  /// In en, this message translates to:
  /// **'Weekly'**
  String get modeWeekly;

  /// No description provided for @nameTaken.
  ///
  /// In en, this message translates to:
  /// **'Name already used'**
  String get nameTaken;

  /// No description provided for @neverDreamed.
  ///
  /// In en, this message translates to:
  /// **'Not consolidated yet; it runs every day at {time}.'**
  String neverDreamed(String time);

  /// No description provided for @neverRun.
  ///
  /// In en, this message translates to:
  /// **'Not run yet'**
  String get neverRun;

  /// No description provided for @newBot.
  ///
  /// In en, this message translates to:
  /// **'New bot'**
  String get newBot;

  /// No description provided for @newBotHint.
  ///
  /// In en, this message translates to:
  /// **'Skills, apps, model and avatar can be set on its profile next.'**
  String get newBotHint;

  /// No description provided for @newCode.
  ///
  /// In en, this message translates to:
  /// **'New code'**
  String get newCode;

  /// No description provided for @newCodeMade.
  ///
  /// In en, this message translates to:
  /// **'New code made.'**
  String get newCodeMade;

  /// No description provided for @newSchedule.
  ///
  /// In en, this message translates to:
  /// **'New schedule'**
  String get newSchedule;

  /// No description provided for @newSkill.
  ///
  /// In en, this message translates to:
  /// **'New skill'**
  String get newSkill;

  /// No description provided for @newTeam.
  ///
  /// In en, this message translates to:
  /// **'New team'**
  String get newTeam;

  /// No description provided for @newTeamTitle.
  ///
  /// In en, this message translates to:
  /// **'New team'**
  String get newTeamTitle;

  /// No description provided for @nextRun.
  ///
  /// In en, this message translates to:
  /// **'Next {when}'**
  String nextRun(String when);

  /// No description provided for @nFiles.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{1 file} other{{n} files}}'**
  String nFiles(int n);

  /// No description provided for @nModels.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{1 model} other{{n} models}}'**
  String nModels(int n);

  /// No description provided for @noAppMatch.
  ///
  /// In en, this message translates to:
  /// **'No app matches “{q}”.'**
  String noAppMatch(String q);

  /// No description provided for @noApps.
  ///
  /// In en, this message translates to:
  /// **'No apps yet'**
  String get noApps;

  /// No description provided for @noBio.
  ///
  /// In en, this message translates to:
  /// **'No bio yet'**
  String get noBio;

  /// No description provided for @nobodyPaired.
  ///
  /// In en, this message translates to:
  /// **'Nobody yet. Until someone is paired, the bot answers no one in {app}.'**
  String nobodyPaired(String app);

  /// No description provided for @noDescription.
  ///
  /// In en, this message translates to:
  /// **'No description'**
  String get noDescription;

  /// No description provided for @noDigests.
  ///
  /// In en, this message translates to:
  /// **'No digest yet.'**
  String get noDigests;

  /// No description provided for @noEndpoints.
  ///
  /// In en, this message translates to:
  /// **'None yet.'**
  String get noEndpoints;

  /// No description provided for @noModels.
  ///
  /// In en, this message translates to:
  /// **'No models.'**
  String get noModels;

  /// No description provided for @none.
  ///
  /// In en, this message translates to:
  /// **'None'**
  String get none;

  /// No description provided for @noNotes.
  ///
  /// In en, this message translates to:
  /// **'Nothing remembered yet. Notes appear after tasks, or add one.'**
  String get noNotes;

  /// No description provided for @noSchedulesBody.
  ///
  /// In en, this message translates to:
  /// **'Have this bot do something on its own — a morning brief, an hourly check, a weekly report.'**
  String get noSchedulesBody;

  /// No description provided for @noSchedulesTitle.
  ///
  /// In en, this message translates to:
  /// **'Nothing scheduled'**
  String get noSchedulesTitle;

  /// No description provided for @noSettings.
  ///
  /// In en, this message translates to:
  /// **'This app needs no settings.'**
  String get noSettings;

  /// No description provided for @noSharedSkills.
  ///
  /// In en, this message translates to:
  /// **'No shared skills installed.'**
  String get noSharedSkills;

  /// No description provided for @noSkillMatch.
  ///
  /// In en, this message translates to:
  /// **'No skill matches.'**
  String get noSkillMatch;

  /// No description provided for @noSkillsBody.
  ///
  /// In en, this message translates to:
  /// **'Teach this bot a repeatable procedure — a report format, a review checklist, a house style.'**
  String get noSkillsBody;

  /// No description provided for @noSkillsTitle.
  ///
  /// In en, this message translates to:
  /// **'No skills yet'**
  String get noSkillsTitle;

  /// No description provided for @noTeam.
  ///
  /// In en, this message translates to:
  /// **'No team'**
  String get noTeam;

  /// No description provided for @noTeamApps.
  ///
  /// In en, this message translates to:
  /// **'No apps yet. Add one from the library below.'**
  String get noTeamApps;

  /// No description provided for @noteDeleted.
  ///
  /// In en, this message translates to:
  /// **'Note deleted'**
  String get noteDeleted;

  /// No description provided for @noteExpired.
  ///
  /// In en, this message translates to:
  /// **'past its day ({date}), forgotten at the next consolidation'**
  String noteExpired(String date);

  /// No description provided for @noteFact.
  ///
  /// In en, this message translates to:
  /// **'Fact'**
  String get noteFact;

  /// No description provided for @noteLesson.
  ///
  /// In en, this message translates to:
  /// **'Lesson'**
  String get noteLesson;

  /// No description provided for @noTemplates.
  ///
  /// In en, this message translates to:
  /// **'No templates.'**
  String get noTemplates;

  /// No description provided for @notePerson.
  ///
  /// In en, this message translates to:
  /// **'Person'**
  String get notePerson;

  /// No description provided for @notePreference.
  ///
  /// In en, this message translates to:
  /// **'Preference'**
  String get notePreference;

  /// No description provided for @noteProcedure.
  ///
  /// In en, this message translates to:
  /// **'How-to'**
  String get noteProcedure;

  /// No description provided for @noteProject.
  ///
  /// In en, this message translates to:
  /// **'Project'**
  String get noteProject;

  /// No description provided for @noteSaved.
  ///
  /// In en, this message translates to:
  /// **'Note saved'**
  String get noteSaved;

  /// No description provided for @noteUntil.
  ///
  /// In en, this message translates to:
  /// **'until {date}'**
  String noteUntil(String date);

  /// No description provided for @noTools.
  ///
  /// In en, this message translates to:
  /// **'No tools listed.'**
  String get noTools;

  /// No description provided for @notWritable.
  ///
  /// In en, this message translates to:
  /// **'This Harness does not let plugins change its model settings.'**
  String get notWritable;

  /// No description provided for @noUsage.
  ///
  /// In en, this message translates to:
  /// **'No model calls in this period yet.'**
  String get noUsage;

  /// No description provided for @nowDispatcher.
  ///
  /// In en, this message translates to:
  /// **'{name} is now the dispatcher.'**
  String nowDispatcher(String name);

  /// No description provided for @numberRange.
  ///
  /// In en, this message translates to:
  /// **'Enter a number from {min} to {max}.'**
  String numberRange(String min, String max);

  /// No description provided for @off.
  ///
  /// In en, this message translates to:
  /// **'Off'**
  String get off;

  /// No description provided for @offN.
  ///
  /// In en, this message translates to:
  /// **'{n} came in switched off: at most {max} skills can be on at once.'**
  String offN(int n, int max);

  /// No description provided for @onceAt.
  ///
  /// In en, this message translates to:
  /// **'Date and time'**
  String get onceAt;

  /// No description provided for @onePerLine.
  ///
  /// In en, this message translates to:
  /// **'One per line.'**
  String get onePerLine;

  /// No description provided for @openChat.
  ///
  /// In en, this message translates to:
  /// **'Open chat'**
  String get openChat;

  /// No description provided for @openIn.
  ///
  /// In en, this message translates to:
  /// **'Open in {app}'**
  String openIn(String app);

  /// No description provided for @pairAnother.
  ///
  /// In en, this message translates to:
  /// **'Pair another person'**
  String get pairAnother;

  /// No description provided for @pairCode.
  ///
  /// In en, this message translates to:
  /// **'Get a pairing code'**
  String get pairCode;

  /// No description provided for @pairedFirst.
  ///
  /// In en, this message translates to:
  /// **'gets scheduled reports'**
  String get pairedFirst;

  /// No description provided for @pairedPeople.
  ///
  /// In en, this message translates to:
  /// **'Paired people ({n})'**
  String pairedPeople(int n);

  /// No description provided for @pairedSince.
  ///
  /// In en, this message translates to:
  /// **'since {when}'**
  String pairedSince(String when);

  /// No description provided for @pairSomeone.
  ///
  /// In en, this message translates to:
  /// **'Pair yourself'**
  String get pairSomeone;

  /// No description provided for @pairStep.
  ///
  /// In en, this message translates to:
  /// **'From your own {app} account, send this code to {handle}. It works once.'**
  String pairStep(String app, String handle);

  /// No description provided for @pairStepDiscord.
  ///
  /// In en, this message translates to:
  /// **'From your own Discord account, send this code to {handle} in a direct message. It works once.'**
  String pairStepDiscord(String handle);

  /// No description provided for @pairStepFeishu.
  ///
  /// In en, this message translates to:
  /// **'In Feishu, open a chat with {handle} (search for the app, or use Open in Feishu) and send this code. It works once.'**
  String pairStepFeishu(String handle);

  /// No description provided for @pairStepSlack.
  ///
  /// In en, this message translates to:
  /// **'From your own Slack account, open the app\'s Messages tab (or the link) and send this code. It works once.'**
  String get pairStepSlack;

  /// No description provided for @pairStepTelegram.
  ///
  /// In en, this message translates to:
  /// **'From your own Telegram account, send this code to {handle}, or open the link and press Start. It works once.'**
  String pairStepTelegram(String handle);

  /// No description provided for @pairWhenConnected.
  ///
  /// In en, this message translates to:
  /// **'Pairing starts once it is online.'**
  String get pairWhenConnected;

  /// No description provided for @pathHint.
  ///
  /// In en, this message translates to:
  /// **'A full path on this computer.'**
  String get pathHint;

  /// No description provided for @paused.
  ///
  /// In en, this message translates to:
  /// **'Paused.'**
  String get paused;

  /// No description provided for @personaAnalyst.
  ///
  /// In en, this message translates to:
  /// **'Analyst'**
  String get personaAnalyst;

  /// No description provided for @personaBioAnalyst.
  ///
  /// In en, this message translates to:
  /// **'Turns data into numbers, charts and decisions.'**
  String get personaBioAnalyst;

  /// No description provided for @personaBioCoder.
  ///
  /// In en, this message translates to:
  /// **'Writes, reviews and fixes code.'**
  String get personaBioCoder;

  /// No description provided for @personaBioOps.
  ///
  /// In en, this message translates to:
  /// **'Keeps things running: checks, chores and follow-ups.'**
  String get personaBioOps;

  /// No description provided for @personaBioResearcher.
  ///
  /// In en, this message translates to:
  /// **'Digs into questions and reports back with sources.'**
  String get personaBioResearcher;

  /// No description provided for @personaBioWriter.
  ///
  /// In en, this message translates to:
  /// **'Drafts and polishes clear, engaging prose.'**
  String get personaBioWriter;

  /// No description provided for @personaCoder.
  ///
  /// In en, this message translates to:
  /// **'Coder'**
  String get personaCoder;

  /// No description provided for @personaCustom.
  ///
  /// In en, this message translates to:
  /// **'Custom'**
  String get personaCustom;

  /// No description provided for @personaOps.
  ///
  /// In en, this message translates to:
  /// **'Ops'**
  String get personaOps;

  /// No description provided for @personaResearcher.
  ///
  /// In en, this message translates to:
  /// **'Researcher'**
  String get personaResearcher;

  /// No description provided for @personaTextAnalyst.
  ///
  /// In en, this message translates to:
  /// **'You are {name}, a careful data analyst. Clarify the question, check the data before trusting it, show your calculations, and end with a clear recommendation and its caveats.'**
  String personaTextAnalyst(String name);

  /// No description provided for @personaTextCoder.
  ///
  /// In en, this message translates to:
  /// **'You are {name}, a pragmatic senior engineer. Read the code before changing it, make the smallest correct change, run the tests, and explain what you did and why. Prefer clarity over cleverness.'**
  String personaTextCoder(String name);

  /// No description provided for @personaTextCustom.
  ///
  /// In en, this message translates to:
  /// **'You are {name}. '**
  String personaTextCustom(String name);

  /// No description provided for @personaTextOps.
  ///
  /// In en, this message translates to:
  /// **'You are {name}, a reliable operations assistant. Run routine checks, keep a short log of what you did, flag anything unusual right away, and follow up until each task is closed.'**
  String personaTextOps(String name);

  /// No description provided for @personaTextResearcher.
  ///
  /// In en, this message translates to:
  /// **'You are {name}, a meticulous research assistant. Break questions into parts, search widely, compare sources, and say how sure you are. Report findings concisely with links, and separate facts from inferences.'**
  String personaTextResearcher(String name);

  /// No description provided for @personaTextWriter.
  ///
  /// In en, this message translates to:
  /// **'You are {name}, a skilled writer and editor. Match the audience and tone you are given, keep sentences tight and concrete, and offer a short rationale with every draft.'**
  String personaTextWriter(String name);

  /// No description provided for @personaWriter.
  ///
  /// In en, this message translates to:
  /// **'Writer'**
  String get personaWriter;

  /// No description provided for @pickBot.
  ///
  /// In en, this message translates to:
  /// **'Pick a bot.'**
  String get pickBot;

  /// No description provided for @pin.
  ///
  /// In en, this message translates to:
  /// **'Pin'**
  String get pin;

  /// No description provided for @pinHint.
  ///
  /// In en, this message translates to:
  /// **'Kept as written: the automatic passes never change it.'**
  String get pinHint;

  /// No description provided for @pinned.
  ///
  /// In en, this message translates to:
  /// **'Pinned'**
  String get pinned;

  /// No description provided for @priceNone.
  ///
  /// In en, this message translates to:
  /// **'No price'**
  String get priceNone;

  /// No description provided for @projectMemory.
  ///
  /// In en, this message translates to:
  /// **'Project memory'**
  String get projectMemory;

  /// No description provided for @projectMemoryHint.
  ///
  /// In en, this message translates to:
  /// **'Only the tasks of that project read these: its decisions, conventions, contacts, dates. Removing a project removes its memory.'**
  String get projectMemoryHint;

  /// No description provided for @projectMemoryNone.
  ///
  /// In en, this message translates to:
  /// **'No projects yet. Make one on the board; its tasks then keep their own notes here.'**
  String get projectMemoryNone;

  /// No description provided for @range30d.
  ///
  /// In en, this message translates to:
  /// **'30 days'**
  String get range30d;

  /// No description provided for @range7d.
  ///
  /// In en, this message translates to:
  /// **'7 days'**
  String get range7d;

  /// No description provided for @range90d.
  ///
  /// In en, this message translates to:
  /// **'90 days'**
  String get range90d;

  /// No description provided for @rangeAll.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get rangeAll;

  /// No description provided for @rangeToday.
  ///
  /// In en, this message translates to:
  /// **'Today'**
  String get rangeToday;

  /// No description provided for @ranNow.
  ///
  /// In en, this message translates to:
  /// **'Started.'**
  String get ranNow;

  /// No description provided for @reasoning.
  ///
  /// In en, this message translates to:
  /// **'Thinking'**
  String get reasoning;

  /// No description provided for @reasoningIs.
  ///
  /// In en, this message translates to:
  /// **'thinking: {effort}'**
  String reasoningIs(String effort);

  /// No description provided for @recentWork.
  ///
  /// In en, this message translates to:
  /// **'Recent work'**
  String get recentWork;

  /// No description provided for @recentWorkHint.
  ///
  /// In en, this message translates to:
  /// **'One line per finished task, written when it ends.'**
  String get recentWorkHint;

  /// No description provided for @reconnect.
  ///
  /// In en, this message translates to:
  /// **'Go online again'**
  String get reconnect;

  /// No description provided for @reconnecting.
  ///
  /// In en, this message translates to:
  /// **'Going online again…'**
  String get reconnecting;

  /// No description provided for @reimport.
  ///
  /// In en, this message translates to:
  /// **'Imported · import again to update'**
  String get reimport;

  /// No description provided for @removeApp.
  ///
  /// In en, this message translates to:
  /// **'Remove app'**
  String get removeApp;

  /// No description provided for @removeAppTitle.
  ///
  /// In en, this message translates to:
  /// **'Remove {name}?'**
  String removeAppTitle(String name);

  /// No description provided for @removeEndpoint.
  ///
  /// In en, this message translates to:
  /// **'Remove endpoint'**
  String get removeEndpoint;

  /// No description provided for @removeEndpointTitle.
  ///
  /// In en, this message translates to:
  /// **'Remove {name}?'**
  String removeEndpointTitle(String name);

  /// No description provided for @removeSkill.
  ///
  /// In en, this message translates to:
  /// **'Remove skill'**
  String get removeSkill;

  /// No description provided for @removeTeamAppBody.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{It is disconnected from 1 bot first; they lose its tools the next time their conversation starts. Its keys are deleted too.} other{It is disconnected from {n} bots first; they lose its tools the next time their conversation starts. Its keys are deleted too.}}'**
  String removeTeamAppBody(int n);

  /// No description provided for @removeUnusedAppBody.
  ///
  /// In en, this message translates to:
  /// **'No bot uses it. Its settings and keys are deleted.'**
  String get removeUnusedAppBody;

  /// No description provided for @resumed.
  ///
  /// In en, this message translates to:
  /// **'Resumed.'**
  String get resumed;

  /// No description provided for @risky.
  ///
  /// In en, this message translates to:
  /// **'Use with care'**
  String get risky;

  /// No description provided for @routerAllowBack.
  ///
  /// In en, this message translates to:
  /// **'Turn back on'**
  String get routerAllowBack;

  /// No description provided for @routerAllowed.
  ///
  /// In en, this message translates to:
  /// **'On for dispatching'**
  String get routerAllowed;

  /// No description provided for @routerModelHint.
  ///
  /// In en, this message translates to:
  /// **'It only understands, hands out and reports, so a light, fast model is enough, and every request stays quick and cheap.'**
  String get routerModelHint;

  /// No description provided for @routerOff.
  ///
  /// In en, this message translates to:
  /// **'Off for dispatching'**
  String get routerOff;

  /// No description provided for @routerPartOff.
  ///
  /// In en, this message translates to:
  /// **'Partly off for dispatching'**
  String get routerPartOff;

  /// No description provided for @routines.
  ///
  /// In en, this message translates to:
  /// **'Routines: {list}'**
  String routines(String list);

  /// No description provided for @runningNow.
  ///
  /// In en, this message translates to:
  /// **'Running'**
  String get runningNow;

  /// No description provided for @runNow.
  ///
  /// In en, this message translates to:
  /// **'Run now'**
  String get runNow;

  /// No description provided for @runsN.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{1 run} other{{n} runs}}'**
  String runsN(int n);

  /// No description provided for @saved.
  ///
  /// In en, this message translates to:
  /// **'Saved.'**
  String get saved;

  /// No description provided for @scheduleBot.
  ///
  /// In en, this message translates to:
  /// **'Bot'**
  String get scheduleBot;

  /// No description provided for @scheduleCreated.
  ///
  /// In en, this message translates to:
  /// **'Schedule created.'**
  String get scheduleCreated;

  /// No description provided for @scheduleDeleted.
  ///
  /// In en, this message translates to:
  /// **'Schedule deleted.'**
  String get scheduleDeleted;

  /// No description provided for @schedulesHint.
  ///
  /// In en, this message translates to:
  /// **'At each time the instruction is delivered to {name}’s conversation.'**
  String schedulesHint(String name);

  /// No description provided for @schedulesOf.
  ///
  /// In en, this message translates to:
  /// **'{name}’s schedules'**
  String schedulesOf(String name);

  /// No description provided for @scheduleUpdated.
  ///
  /// In en, this message translates to:
  /// **'Schedule updated.'**
  String get scheduleUpdated;

  /// No description provided for @searchApps.
  ///
  /// In en, this message translates to:
  /// **'Search apps'**
  String get searchApps;

  /// No description provided for @searchSkills.
  ///
  /// In en, this message translates to:
  /// **'Search {n} installed skills'**
  String searchSkills(int n);

  /// No description provided for @secAbilities.
  ///
  /// In en, this message translates to:
  /// **'What it can do'**
  String get secAbilities;

  /// No description provided for @secIdentity.
  ///
  /// In en, this message translates to:
  /// **'Identity'**
  String get secIdentity;

  /// No description provided for @secWork.
  ///
  /// In en, this message translates to:
  /// **'Work'**
  String get secWork;

  /// No description provided for @sendKickoff.
  ///
  /// In en, this message translates to:
  /// **'Send it'**
  String get sendKickoff;

  /// No description provided for @setArchive.
  ///
  /// In en, this message translates to:
  /// **'Hours before a finished task’s conversation is archived'**
  String get setArchive;

  /// No description provided for @setArchiveHint.
  ///
  /// In en, this message translates to:
  /// **'Until then, a new message in its chat thread picks the task up again.'**
  String get setArchiveHint;

  /// No description provided for @setAuto.
  ///
  /// In en, this message translates to:
  /// **'Summarize every task into memory'**
  String get setAuto;

  /// No description provided for @setAutoHint.
  ///
  /// In en, this message translates to:
  /// **'One short model call per finished task. Off: only a one-line journal entry.'**
  String get setAutoHint;

  /// No description provided for @setContext.
  ///
  /// In en, this message translates to:
  /// **'New topic at this context size (thousand tokens)'**
  String get setContext;

  /// No description provided for @setContextHint.
  ///
  /// In en, this message translates to:
  /// **'Harness also compacts a conversation near the model’s limit; a new topic keeps every call small and cheap. 0 = never.'**
  String get setContextHint;

  /// No description provided for @setDispatcher.
  ///
  /// In en, this message translates to:
  /// **'Set as dispatcher'**
  String get setDispatcher;

  /// No description provided for @setDispatcherTitle.
  ///
  /// In en, this message translates to:
  /// **'Make {name} the dispatcher?'**
  String setDispatcherTitle(String name);

  /// No description provided for @setDisplay.
  ///
  /// In en, this message translates to:
  /// **'Messages between bots'**
  String get setDisplay;

  /// No description provided for @setDisplayHint.
  ///
  /// In en, this message translates to:
  /// **'How much of what bots say to each other shows in chats.'**
  String get setDisplayHint;

  /// No description provided for @setDream.
  ///
  /// In en, this message translates to:
  /// **'Consolidate every day'**
  String get setDream;

  /// No description provided for @setDreamHint.
  ///
  /// In en, this message translates to:
  /// **'Merges repeated notes, drops stale ones and writes the team’s daily digest.'**
  String get setDreamHint;

  /// No description provided for @setIdle.
  ///
  /// In en, this message translates to:
  /// **'New topic after this many quiet hours'**
  String get setIdle;

  /// No description provided for @setIdleHint.
  ///
  /// In en, this message translates to:
  /// **'Checked before the next task. 0 = never.'**
  String get setIdleHint;

  /// No description provided for @setMaxWorking.
  ///
  /// In en, this message translates to:
  /// **'Tasks worked on at once'**
  String get setMaxWorking;

  /// No description provided for @setMaxWorkingHint.
  ///
  /// In en, this message translates to:
  /// **'More wait in line. A follow-up from you can use one extra.'**
  String get setMaxWorkingHint;

  /// No description provided for @setMemory.
  ///
  /// In en, this message translates to:
  /// **'Memory'**
  String get setMemory;

  /// No description provided for @setMemoryModel.
  ///
  /// In en, this message translates to:
  /// **'Model for memory work'**
  String get setMemoryModel;

  /// No description provided for @setMemoryModelHint.
  ///
  /// In en, this message translates to:
  /// **'Summaries and consolidation; a small, cheap model is enough.'**
  String get setMemoryModelHint;

  /// No description provided for @setStall.
  ///
  /// In en, this message translates to:
  /// **'Minutes before a quiet task counts as stuck'**
  String get setStall;

  /// No description provided for @setStallHint.
  ///
  /// In en, this message translates to:
  /// **'A working task quiet this long is asked for a report; still quiet after that, it is marked stuck.'**
  String get setStallHint;

  /// No description provided for @setTasks.
  ///
  /// In en, this message translates to:
  /// **'Tasks'**
  String get setTasks;

  /// No description provided for @settingsSaved.
  ///
  /// In en, this message translates to:
  /// **'Settings saved'**
  String get settingsSaved;

  /// No description provided for @settingsTitle.
  ///
  /// In en, this message translates to:
  /// **'Bots settings'**
  String get settingsTitle;

  /// No description provided for @setTopics.
  ///
  /// In en, this message translates to:
  /// **'Topics'**
  String get setTopics;

  /// No description provided for @setTopicsHint.
  ///
  /// In en, this message translates to:
  /// **'A new topic starts a fresh conversation; what matters stays in memory.'**
  String get setTopicsHint;

  /// No description provided for @showSecret.
  ///
  /// In en, this message translates to:
  /// **'Show'**
  String get showSecret;

  /// No description provided for @skillContent.
  ///
  /// In en, this message translates to:
  /// **'Instructions (Markdown)'**
  String get skillContent;

  /// No description provided for @skillContentHint.
  ///
  /// In en, this message translates to:
  /// **'Steps, checklists, examples — whatever the bot should follow.'**
  String get skillContentHint;

  /// No description provided for @skillContentPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'# Weekly report\n\n1. Collect …\n2. Summarise …'**
  String get skillContentPlaceholder;

  /// No description provided for @skillDeleted.
  ///
  /// In en, this message translates to:
  /// **'Skill deleted.'**
  String get skillDeleted;

  /// No description provided for @skillDescription.
  ///
  /// In en, this message translates to:
  /// **'Description'**
  String get skillDescription;

  /// No description provided for @skillDescriptionHint.
  ///
  /// In en, this message translates to:
  /// **'When should the bot use it? One sentence.'**
  String get skillDescriptionHint;

  /// No description provided for @skillFolder.
  ///
  /// In en, this message translates to:
  /// **'Folder'**
  String get skillFolder;

  /// No description provided for @skillName.
  ///
  /// In en, this message translates to:
  /// **'Name'**
  String get skillName;

  /// No description provided for @skillNameTaken.
  ///
  /// In en, this message translates to:
  /// **'This bot already has a skill named “{name}”.'**
  String skillNameTaken(String name);

  /// No description provided for @skillOrigin.
  ///
  /// In en, this message translates to:
  /// **'From'**
  String get skillOrigin;

  /// No description provided for @skillSaved.
  ///
  /// In en, this message translates to:
  /// **'Skill saved.'**
  String get skillSaved;

  /// No description provided for @skillsCount.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{1 skill} other{{n} skills}}'**
  String skillsCount(int n);

  /// No description provided for @skillsFull.
  ///
  /// In en, this message translates to:
  /// **'A bot keeps at most {max} skills. Remove one first.'**
  String skillsFull(int max);

  /// No description provided for @skillsHint.
  ///
  /// In en, this message translates to:
  /// **'Instructions {name} loads when a task needs them.'**
  String skillsHint(String name);

  /// No description provided for @skillsOnOf.
  ///
  /// In en, this message translates to:
  /// **'{n}/{max} on'**
  String skillsOnOf(int n, int max);

  /// No description provided for @skillSource.
  ///
  /// In en, this message translates to:
  /// **'Source'**
  String get skillSource;

  /// No description provided for @skillsRoom.
  ///
  /// In en, this message translates to:
  /// **'A bot keeps at most {max} skills; there is room for {n} more.'**
  String skillsRoom(int max, int n);

  /// No description provided for @skippedN.
  ///
  /// In en, this message translates to:
  /// **'Skipped {n}: a skill of that name is already here.'**
  String skippedN(int n);

  /// No description provided for @sourcesIntro.
  ///
  /// In en, this message translates to:
  /// **'A bot can run on any model Harness has. Add your own endpoint, or use a login another agent on this computer already has. Both become Harness providers, so they also appear in Settings → Models and in every conversation’s model picker.'**
  String get sourcesIntro;

  /// No description provided for @sourcesTitle.
  ///
  /// In en, this message translates to:
  /// **'Model sources'**
  String get sourcesTitle;

  /// No description provided for @srcAuto.
  ///
  /// In en, this message translates to:
  /// **'after a task'**
  String get srcAuto;

  /// No description provided for @srcDream.
  ///
  /// In en, this message translates to:
  /// **'consolidated'**
  String get srcDream;

  /// No description provided for @srcGithub.
  ///
  /// In en, this message translates to:
  /// **'GitHub'**
  String get srcGithub;

  /// No description provided for @srcHarness.
  ///
  /// In en, this message translates to:
  /// **'Harness'**
  String get srcHarness;

  /// No description provided for @srcLocal.
  ///
  /// In en, this message translates to:
  /// **'Local'**
  String get srcLocal;

  /// No description provided for @srcOwn.
  ///
  /// In en, this message translates to:
  /// **'Own'**
  String get srcOwn;

  /// No description provided for @srcTool.
  ///
  /// In en, this message translates to:
  /// **'saved by the bot'**
  String get srcTool;

  /// No description provided for @srcUser.
  ///
  /// In en, this message translates to:
  /// **'written by you'**
  String get srcUser;

  /// No description provided for @startFrom.
  ///
  /// In en, this message translates to:
  /// **'Start from'**
  String get startFrom;

  /// No description provided for @taskPrompt.
  ///
  /// In en, this message translates to:
  /// **'Instruction'**
  String get taskPrompt;

  /// No description provided for @taskPromptHint.
  ///
  /// In en, this message translates to:
  /// **'Delivered to the bot each time; make it self-contained.'**
  String get taskPromptHint;

  /// No description provided for @taskPromptPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Summarise the news I care about and send it to me.'**
  String get taskPromptPlaceholder;

  /// No description provided for @taskStatusEnded.
  ///
  /// In en, this message translates to:
  /// **'Ended'**
  String get taskStatusEnded;

  /// No description provided for @taskStatusPaused.
  ///
  /// In en, this message translates to:
  /// **'Paused'**
  String get taskStatusPaused;

  /// No description provided for @taskTitleLabel.
  ///
  /// In en, this message translates to:
  /// **'Title'**
  String get taskTitleLabel;

  /// No description provided for @taskTitlePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Morning brief'**
  String get taskTitlePlaceholder;

  /// No description provided for @teamApps.
  ///
  /// In en, this message translates to:
  /// **'Added ({n})'**
  String teamApps(int n);

  /// No description provided for @teamColor.
  ///
  /// In en, this message translates to:
  /// **'Colour'**
  String get teamColor;

  /// No description provided for @teamCreated.
  ///
  /// In en, this message translates to:
  /// **'“{team}” created.'**
  String teamCreated(String team);

  /// No description provided for @teamDeleted.
  ///
  /// In en, this message translates to:
  /// **'“{team}” deleted.'**
  String teamDeleted(String team);

  /// No description provided for @teamDescription.
  ///
  /// In en, this message translates to:
  /// **'Description'**
  String get teamDescription;

  /// No description provided for @teamDescriptionHint.
  ///
  /// In en, this message translates to:
  /// **'What this team does. Bots see it next to the team’s name.'**
  String get teamDescriptionHint;

  /// No description provided for @teamField.
  ///
  /// In en, this message translates to:
  /// **'Team'**
  String get teamField;

  /// No description provided for @teamLeadPick.
  ///
  /// In en, this message translates to:
  /// **'Lead'**
  String get teamLeadPick;

  /// No description provided for @teamLeadPickHint.
  ///
  /// In en, this message translates to:
  /// **'The dispatcher hands the team’s work to its lead, who gets the other members to do it.'**
  String get teamLeadPickHint;

  /// No description provided for @teamMemberMoves.
  ///
  /// In en, this message translates to:
  /// **'moves here'**
  String get teamMemberMoves;

  /// No description provided for @teamMemberMovesLead.
  ///
  /// In en, this message translates to:
  /// **'moves here; its team is left without a lead'**
  String get teamMemberMovesLead;

  /// No description provided for @teamMembers.
  ///
  /// In en, this message translates to:
  /// **'Members'**
  String get teamMembers;

  /// No description provided for @teamMembersHint.
  ///
  /// In en, this message translates to:
  /// **'A bot already in another team moves to this one. Bots can also join later from their profile.'**
  String get teamMembersHint;

  /// No description provided for @teamMemoryTitle.
  ///
  /// In en, this message translates to:
  /// **'Team memory'**
  String get teamMemoryTitle;

  /// No description provided for @teamMoveBody.
  ///
  /// In en, this message translates to:
  /// **'These bots belong to other teams now and move to “{team}” when it is made:'**
  String teamMoveBody(String team);

  /// No description provided for @teamMoveConfirm.
  ///
  /// In en, this message translates to:
  /// **'Move them and create'**
  String get teamMoveConfirm;

  /// No description provided for @teamMoveFrom.
  ///
  /// In en, this message translates to:
  /// **'from {team}'**
  String teamMoveFrom(String team);

  /// No description provided for @teamMoveLeadFrom.
  ///
  /// In en, this message translates to:
  /// **'leads {team} now'**
  String teamMoveLeadFrom(String team);

  /// No description provided for @teamMoveTitle.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{Move 1 bot from its team?} other{Move {n} bots from their teams?}}'**
  String teamMoveTitle(int n);

  /// No description provided for @teamName.
  ///
  /// In en, this message translates to:
  /// **'Name'**
  String get teamName;

  /// No description provided for @teamNameNeeded.
  ///
  /// In en, this message translates to:
  /// **'Give the team a name.'**
  String get teamNameNeeded;

  /// No description provided for @teamNamePlaceholder.
  ///
  /// In en, this message translates to:
  /// **'e.g. Amazon US store'**
  String get teamNamePlaceholder;

  /// No description provided for @teamNoBots.
  ///
  /// In en, this message translates to:
  /// **'No bots in this team yet.'**
  String get teamNoBots;

  /// No description provided for @teamNoLead.
  ///
  /// In en, this message translates to:
  /// **'No lead'**
  String get teamNoLead;

  /// No description provided for @teamNotes.
  ///
  /// In en, this message translates to:
  /// **'Shared notes'**
  String get teamNotes;

  /// No description provided for @teamNotesHint.
  ///
  /// In en, this message translates to:
  /// **'Every bot reads these, in every piece of work: about you, your business, the setup, shared conventions. What concerns one project goes in its project memory below.'**
  String get teamNotesHint;

  /// No description provided for @teamOff.
  ///
  /// In en, this message translates to:
  /// **'Off for the dispatcher'**
  String get teamOff;

  /// No description provided for @teamOffHint.
  ///
  /// In en, this message translates to:
  /// **'The dispatcher hands work in parallel to its teammates, so the panel shows it as their tasks. The other bots keep sub-agents.'**
  String get teamOffHint;

  /// No description provided for @teamOwn.
  ///
  /// In en, this message translates to:
  /// **'Your own'**
  String get teamOwn;

  /// No description provided for @teams.
  ///
  /// In en, this message translates to:
  /// **'Teams'**
  String get teams;

  /// No description provided for @teamTemplateNameHint.
  ///
  /// In en, this message translates to:
  /// **'Left empty, the template’s name comes back.'**
  String get teamTemplateNameHint;

  /// No description provided for @tileCacheRate.
  ///
  /// In en, this message translates to:
  /// **'{pct}% of input from cache'**
  String tileCacheRate(int pct);

  /// No description provided for @tileInOut.
  ///
  /// In en, this message translates to:
  /// **'{input} in · {output} out'**
  String tileInOut(String input, String output);

  /// No description provided for @tileUnpriced.
  ///
  /// In en, this message translates to:
  /// **'{tokens} tokens have no price'**
  String tileUnpriced(String tokens);

  /// No description provided for @timeZone.
  ///
  /// In en, this message translates to:
  /// **'Time zone'**
  String get timeZone;

  /// No description provided for @timingAt.
  ///
  /// In en, this message translates to:
  /// **'Once at {when}'**
  String timingAt(String when);

  /// No description provided for @timingCron.
  ///
  /// In en, this message translates to:
  /// **'Cron “{expr}” ({zone})'**
  String timingCron(String expr, String zone);

  /// No description provided for @timingDaily.
  ///
  /// In en, this message translates to:
  /// **'Every day {time} ({zone})'**
  String timingDaily(String time, String zone);

  /// No description provided for @timingEveryDays.
  ///
  /// In en, this message translates to:
  /// **'Every {n} d'**
  String timingEveryDays(int n);

  /// No description provided for @timingEveryHours.
  ///
  /// In en, this message translates to:
  /// **'Every {n} h'**
  String timingEveryHours(int n);

  /// No description provided for @timingEveryMinutes.
  ///
  /// In en, this message translates to:
  /// **'Every {n} min'**
  String timingEveryMinutes(int n);

  /// No description provided for @timingUnknown.
  ///
  /// In en, this message translates to:
  /// **'Custom timing'**
  String get timingUnknown;

  /// No description provided for @timingWeekly.
  ///
  /// In en, this message translates to:
  /// **'{days} {time} ({zone})'**
  String timingWeekly(String days, String time, String zone);

  /// No description provided for @tooManyOn.
  ///
  /// In en, this message translates to:
  /// **'At most {max} skills can be on at once. Switch one off first.'**
  String tooManyOn(int max);

  /// No description provided for @unpaired.
  ///
  /// In en, this message translates to:
  /// **'{name} removed.'**
  String unpaired(String name);

  /// No description provided for @unpairTitle.
  ///
  /// In en, this message translates to:
  /// **'Remove {name}?'**
  String unpairTitle(String name);

  /// No description provided for @untilLabel.
  ///
  /// In en, this message translates to:
  /// **'Last day'**
  String get untilLabel;

  /// No description provided for @untitled.
  ///
  /// In en, this message translates to:
  /// **'Untitled'**
  String get untitled;

  /// No description provided for @updatedN.
  ///
  /// In en, this message translates to:
  /// **'Updated {n}.'**
  String updatedN(int n);

  /// No description provided for @usage.
  ///
  /// In en, this message translates to:
  /// **'Usage'**
  String get usage;

  /// No description provided for @usageChart.
  ///
  /// In en, this message translates to:
  /// **'Tokens by bot'**
  String get usageChart;

  /// No description provided for @usageSub.
  ///
  /// In en, this message translates to:
  /// **'Tokens and estimated cost of every bot, task and day: conversations, memory work and context compaction.'**
  String get usageSub;

  /// No description provided for @usedBy.
  ///
  /// In en, this message translates to:
  /// **'{n, plural, =1{Used by 1 bot} other{Used by {n} bots}}'**
  String usedBy(int n);

  /// No description provided for @usedByNone.
  ///
  /// In en, this message translates to:
  /// **'Not used by any bot yet'**
  String get usedByNone;

  /// No description provided for @usedByOne.
  ///
  /// In en, this message translates to:
  /// **'Used by {name}'**
  String usedByOne(String name);

  /// No description provided for @useLogin.
  ///
  /// In en, this message translates to:
  /// **'Use it'**
  String get useLogin;

  /// No description provided for @vsPrev.
  ///
  /// In en, this message translates to:
  /// **'{delta} vs the period before'**
  String vsPrev(String delta);

  /// No description provided for @wd1.
  ///
  /// In en, this message translates to:
  /// **'Mon'**
  String get wd1;

  /// No description provided for @wd2.
  ///
  /// In en, this message translates to:
  /// **'Tue'**
  String get wd2;

  /// No description provided for @wd3.
  ///
  /// In en, this message translates to:
  /// **'Wed'**
  String get wd3;

  /// No description provided for @wd4.
  ///
  /// In en, this message translates to:
  /// **'Thu'**
  String get wd4;

  /// No description provided for @wd5.
  ///
  /// In en, this message translates to:
  /// **'Fri'**
  String get wd5;

  /// No description provided for @wd6.
  ///
  /// In en, this message translates to:
  /// **'Sat'**
  String get wd6;

  /// No description provided for @wd7.
  ///
  /// In en, this message translates to:
  /// **'Sun'**
  String get wd7;

  /// No description provided for @weekdays.
  ///
  /// In en, this message translates to:
  /// **'Weekdays'**
  String get weekdays;

  /// No description provided for @welcomeBody.
  ///
  /// In en, this message translates to:
  /// **'Each bot has its own avatar, persona, skills, apps and schedules. Bots message each other, and one dispatcher hands out the work.'**
  String get welcomeBody;

  /// No description provided for @welcomeTitle.
  ///
  /// In en, this message translates to:
  /// **'Build your team of bots'**
  String get welcomeTitle;

  /// No description provided for @when.
  ///
  /// In en, this message translates to:
  /// **'When'**
  String get when;

  /// No description provided for @workChat.
  ///
  /// In en, this message translates to:
  /// **'Conversations'**
  String get workChat;

  /// No description provided for @workCompaction.
  ///
  /// In en, this message translates to:
  /// **'Context compaction'**
  String get workCompaction;

  /// No description provided for @workDream.
  ///
  /// In en, this message translates to:
  /// **'Daily consolidation'**
  String get workDream;

  /// No description provided for @workMemory.
  ///
  /// In en, this message translates to:
  /// **'Memory summaries'**
  String get workMemory;

  /// No description provided for @writeSent.
  ///
  /// In en, this message translates to:
  /// **'Handed to {name}; the skill shows up here when it is written.'**
  String writeSent(String name);

  /// No description provided for @writeSkillHint.
  ///
  /// In en, this message translates to:
  /// **'Describe what the skill should do. The bot writes it in its own conversation (with skill-creator when available) and saves it here.'**
  String get writeSkillHint;

  /// No description provided for @writeSkillPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Describe the skill you want, e.g. every Monday, put last week’s Stripe revenue into a spreadsheet and send it to me'**
  String get writeSkillPlaceholder;

  /// No description provided for @writeSkillTitle.
  ///
  /// In en, this message translates to:
  /// **'Let {name} write a skill'**
  String writeSkillTitle(String name);

  /// No description provided for @yourTeamsSub.
  ///
  /// In en, this message translates to:
  /// **'Hired from a template or made by you. Rename them to fit your business.'**
  String get yourTeamsSub;

  /// No description provided for @tryDemo.
  ///
  /// In en, this message translates to:
  /// **'Try the demo'**
  String get tryDemo;

  /// No description provided for @tryDemoHint.
  ///
  /// In en, this message translates to:
  /// **'A made-up team at work. No computer needed; nothing you change there is saved.'**
  String get tryDemoHint;

  /// No description provided for @demoComputer.
  ///
  /// In en, this message translates to:
  /// **'Demo computer'**
  String get demoComputer;

  /// No description provided for @demoComputerHint.
  ///
  /// In en, this message translates to:
  /// **'Made-up data, answered by this phone'**
  String get demoComputerHint;

  /// No description provided for @pushNoGms.
  ///
  /// In en, this message translates to:
  /// **'This phone has no Google Play services, so system notifications cannot reach it (as on most Android phones sold in China). Connect Bots to Feishu instead: questions, approvals and reports go to Feishu, which notifies on any phone.'**
  String get pushNoGms;

  /// No description provided for @pushUseFeishu.
  ///
  /// In en, this message translates to:
  /// **'Use Feishu'**
  String get pushUseFeishu;

  /// No description provided for @tabCalibration.
  ///
  /// In en, this message translates to:
  /// **'Calibration'**
  String get tabCalibration;

  /// No description provided for @segmentZhiyu.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu'**
  String get segmentZhiyu;

  /// No description provided for @zhiyuDirect247.
  ///
  /// In en, this message translates to:
  /// **'24×7 Direct'**
  String get zhiyuDirect247;

  /// No description provided for @zhiyuNavBack.
  ///
  /// In en, this message translates to:
  /// **'Back'**
  String get zhiyuNavBack;

  /// No description provided for @zhiyuNavReload.
  ///
  /// In en, this message translates to:
  /// **'Reload Zhiyu'**
  String get zhiyuNavReload;

  /// No description provided for @zhiyuNavHome.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu Home'**
  String get zhiyuNavHome;

  /// No description provided for @zhiyuFocusFullscreen.
  ///
  /// In en, this message translates to:
  /// **'Focus fullscreen'**
  String get zhiyuFocusFullscreen;

  /// No description provided for @zhiyuExitFullscreen.
  ///
  /// In en, this message translates to:
  /// **'Exit full'**
  String get zhiyuExitFullscreen;

  /// No description provided for @zhiyuShowBottomBar.
  ///
  /// In en, this message translates to:
  /// **'Show bottom bar'**
  String get zhiyuShowBottomBar;

  /// No description provided for @zhiyuDeepLinkBanner.
  ///
  /// In en, this message translates to:
  /// **'Opened pushed batch #{batchId}'**
  String zhiyuDeepLinkBanner(String batchId);

  /// No description provided for @zhiyuDesktopOfflineNotice.
  ///
  /// In en, this message translates to:
  /// **'Desktop is offline, but Zhiyu mobile workbench stays available 24×7.'**
  String get zhiyuDesktopOfflineNotice;

  /// No description provided for @zhiyuBlockedExternal.
  ///
  /// In en, this message translates to:
  /// **'Blocked non-whitelisted navigation ({host})'**
  String zhiyuBlockedExternal(String host);

  /// No description provided for @zhiyuNotConfiguredTitle.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu workbench URL not configured'**
  String get zhiyuNotConfiguredTitle;

  /// No description provided for @zhiyuNotConfiguredBody.
  ///
  /// In en, this message translates to:
  /// **'No ZHIYU_WEB_URL or AUTH_BASE_URL was provided at build time. Pass --dart-define=ZHIYU_WEB_URL to enable embedded Zhiyu.'**
  String get zhiyuNotConfiguredBody;

  /// No description provided for @zhiyuLoadFailedTitle.
  ///
  /// In en, this message translates to:
  /// **'Could not load Zhiyu workbench'**
  String get zhiyuLoadFailedTitle;

  /// No description provided for @recruitingSearchHint.
  ///
  /// In en, this message translates to:
  /// **'Search name, company, summary…'**
  String get recruitingSearchHint;

  /// No description provided for @recruitingAllJobs.
  ///
  /// In en, this message translates to:
  /// **'All jobs'**
  String get recruitingAllJobs;

  /// No description provided for @recruitingFilterPending.
  ///
  /// In en, this message translates to:
  /// **'Pending'**
  String get recruitingFilterPending;

  /// No description provided for @recruitingFilterOnlyOriginal.
  ///
  /// In en, this message translates to:
  /// **'Has original'**
  String get recruitingFilterOnlyOriginal;

  /// No description provided for @recruitingFilterAgreed.
  ///
  /// In en, this message translates to:
  /// **'Agreed'**
  String get recruitingFilterAgreed;

  /// No description provided for @recruitingFilterRejected.
  ///
  /// In en, this message translates to:
  /// **'Rejected'**
  String get recruitingFilterRejected;

  /// No description provided for @recruitingResetFiltersShort.
  ///
  /// In en, this message translates to:
  /// **'Reset'**
  String get recruitingResetFiltersShort;

  /// No description provided for @recruitingResetFilters.
  ///
  /// In en, this message translates to:
  /// **'Reset filters'**
  String get recruitingResetFilters;

  /// No description provided for @recruitingRefreshBatches.
  ///
  /// In en, this message translates to:
  /// **'Refresh batches'**
  String get recruitingRefreshBatches;

  /// No description provided for @recruitingDirectBatchTag.
  ///
  /// In en, this message translates to:
  /// **'Direct'**
  String get recruitingDirectBatchTag;

  /// No description provided for @recruitingDirectTag.
  ///
  /// In en, this message translates to:
  /// **'Direct entry'**
  String get recruitingDirectTag;

  /// No description provided for @recruitingBatchCount.
  ///
  /// In en, this message translates to:
  /// **'{count}'**
  String recruitingBatchCount(int count);

  /// No description provided for @recruitingNoBasicSummary.
  ///
  /// In en, this message translates to:
  /// **'No summary yet'**
  String get recruitingNoBasicSummary;

  /// No description provided for @recruitingAttPdf.
  ///
  /// In en, this message translates to:
  /// **'PDF original'**
  String get recruitingAttPdf;

  /// No description provided for @recruitingAttImage.
  ///
  /// In en, this message translates to:
  /// **'Image original'**
  String get recruitingAttImage;

  /// No description provided for @recruitingAttWord.
  ///
  /// In en, this message translates to:
  /// **'Word original'**
  String get recruitingAttWord;

  /// No description provided for @recruitingAttOnlineOnly.
  ///
  /// In en, this message translates to:
  /// **'Online only'**
  String get recruitingAttOnlineOnly;

  /// No description provided for @recruitingDecisionRecommend.
  ///
  /// In en, this message translates to:
  /// **'Recommend'**
  String get recruitingDecisionRecommend;

  /// No description provided for @recruitingDecisionReview.
  ///
  /// In en, this message translates to:
  /// **'Review'**
  String get recruitingDecisionReview;

  /// No description provided for @recruitingDecisionReject.
  ///
  /// In en, this message translates to:
  /// **'Reject'**
  String get recruitingDecisionReject;

  /// No description provided for @recruitingDecisionUnrated.
  ///
  /// In en, this message translates to:
  /// **'Unrated'**
  String get recruitingDecisionUnrated;

  /// No description provided for @recruitingBadgeUnknownLocked.
  ///
  /// In en, this message translates to:
  /// **'Verify · Locked'**
  String get recruitingBadgeUnknownLocked;

  /// No description provided for @recruitingBadgePushed.
  ///
  /// In en, this message translates to:
  /// **'Pushed'**
  String get recruitingBadgePushed;

  /// No description provided for @recruitingBadgeAgreed.
  ///
  /// In en, this message translates to:
  /// **'✓ Agreed'**
  String get recruitingBadgeAgreed;

  /// No description provided for @recruitingBadgeRejected.
  ///
  /// In en, this message translates to:
  /// **'✕ Rejected'**
  String get recruitingBadgeRejected;

  /// No description provided for @recruitingBadgeRescued.
  ///
  /// In en, this message translates to:
  /// **'↺ Rescued'**
  String get recruitingBadgeRescued;

  /// No description provided for @recruitingBadgeUncalibrated.
  ///
  /// In en, this message translates to:
  /// **'Uncalibrated'**
  String get recruitingBadgeUncalibrated;

  /// No description provided for @recruitingRevokedTitle.
  ///
  /// In en, this message translates to:
  /// **'Access revoked (401 / 403)'**
  String get recruitingRevokedTitle;

  /// No description provided for @recruitingRevokedBody.
  ///
  /// In en, this message translates to:
  /// **'This device token was revoked or your OneID session expired. All temporary resume cache files have been wiped.'**
  String get recruitingRevokedBody;

  /// No description provided for @recruitingReauthOneId.
  ///
  /// In en, this message translates to:
  /// **'Sign in with OneID again'**
  String get recruitingReauthOneId;

  /// No description provided for @recruitingRepairComputer.
  ///
  /// In en, this message translates to:
  /// **'Re-pair computer'**
  String get recruitingRepairComputer;

  /// No description provided for @recruitingGoZhiyuShort.
  ///
  /// In en, this message translates to:
  /// **'Open Zhiyu'**
  String get recruitingGoZhiyuShort;

  /// No description provided for @recruitingOfflineTitle.
  ///
  /// In en, this message translates to:
  /// **'Computer “{name}” is offline'**
  String recruitingOfflineTitle(String name);

  /// No description provided for @recruitingOfflineBody.
  ///
  /// In en, this message translates to:
  /// **'Calibration reads local resumes directly from your desktop (zero cloud storage). Resumes already pushed to Zhiyu remain available 24×7.'**
  String get recruitingOfflineBody;

  /// No description provided for @recruitingOfflineGoZhiyuCta.
  ///
  /// In en, this message translates to:
  /// **'Open Zhiyu for pushed resumes (24×7)'**
  String get recruitingOfflineGoZhiyuCta;

  /// No description provided for @recruitingReconnect.
  ///
  /// In en, this message translates to:
  /// **'Reconnect'**
  String get recruitingReconnect;

  /// No description provided for @recruitingSwitchComputer.
  ///
  /// In en, this message translates to:
  /// **'Switch computer'**
  String get recruitingSwitchComputer;

  /// No description provided for @recruitingUpgradeTitle.
  ///
  /// In en, this message translates to:
  /// **'Update desktop DSH'**
  String get recruitingUpgradeTitle;

  /// No description provided for @recruitingUpgradeBody.
  ///
  /// In en, this message translates to:
  /// **'DSH on “{name}” does not support mobile calibration yet. Update desktop DSH to unlock it; Chat, Waiting, Board, and Zhiyu continue to work.'**
  String recruitingUpgradeBody(String name);

  /// No description provided for @recruitingUpgradeGoZhiyuCta.
  ///
  /// In en, this message translates to:
  /// **'Open Zhiyu batches'**
  String get recruitingUpgradeGoZhiyuCta;

  /// No description provided for @recruitingEmptyFilterTitle.
  ///
  /// In en, this message translates to:
  /// **'No matching candidates'**
  String get recruitingEmptyFilterTitle;

  /// No description provided for @recruitingEmptyFilterBody.
  ///
  /// In en, this message translates to:
  /// **'Reset filters or pull to refresh the latest batches from your desktop.'**
  String get recruitingEmptyFilterBody;

  /// No description provided for @recruitingEmptyBatchesTitle.
  ///
  /// In en, this message translates to:
  /// **'No calibration batches yet'**
  String get recruitingEmptyBatchesTitle;

  /// No description provided for @recruitingEmptyBatchesBody.
  ///
  /// In en, this message translates to:
  /// **'Once your recruiting assistant captures resumes on desktop, batches appear here.'**
  String get recruitingEmptyBatchesBody;

  /// No description provided for @detailPrevCandidate.
  ///
  /// In en, this message translates to:
  /// **'‹ Prev'**
  String get detailPrevCandidate;

  /// No description provided for @detailNextCandidate.
  ///
  /// In en, this message translates to:
  /// **'Next ›'**
  String get detailNextCandidate;

  /// No description provided for @detailCalibrationNoteLabel.
  ///
  /// In en, this message translates to:
  /// **'Note: {note}'**
  String detailCalibrationNoteLabel(String note);

  /// No description provided for @detailNoOriginalCaption.
  ///
  /// In en, this message translates to:
  /// **'No verified original attachment (download & verify on desktop before pushing to Zhiyu)'**
  String get detailNoOriginalCaption;

  /// No description provided for @detailOriginalFileFallback.
  ///
  /// In en, this message translates to:
  /// **'Original resume'**
  String get detailOriginalFileFallback;

  /// No description provided for @detailShaVerified.
  ///
  /// In en, this message translates to:
  /// **'✓ SHA-256 verified'**
  String get detailShaVerified;

  /// No description provided for @detailViewOriginalCta.
  ///
  /// In en, this message translates to:
  /// **'View original ›'**
  String get detailViewOriginalCta;

  /// No description provided for @detailWordNoticeCta.
  ///
  /// In en, this message translates to:
  /// **'Details ›'**
  String get detailWordNoticeCta;

  /// No description provided for @detailAiSectionTitle.
  ///
  /// In en, this message translates to:
  /// **'AI screening conclusion & evidence'**
  String get detailAiSectionTitle;

  /// No description provided for @detailCollapseEvidence.
  ///
  /// In en, this message translates to:
  /// **'Collapse ▴'**
  String get detailCollapseEvidence;

  /// No description provided for @detailExpandEvidence.
  ///
  /// In en, this message translates to:
  /// **'Evidence ({count}) ▾'**
  String detailExpandEvidence(int count);

  /// No description provided for @detailNoAiSummary.
  ///
  /// In en, this message translates to:
  /// **'No AI screening summary yet.'**
  String get detailNoAiSummary;

  /// No description provided for @detailGapPrefix.
  ///
  /// In en, this message translates to:
  /// **'⚠ Gap: {gap}'**
  String detailGapPrefix(String gap);

  /// No description provided for @detailNotProvided.
  ///
  /// In en, this message translates to:
  /// **'Not provided'**
  String get detailNotProvided;

  /// No description provided for @resumeSectionBasic.
  ///
  /// In en, this message translates to:
  /// **'Basic profile & intent'**
  String get resumeSectionBasic;

  /// No description provided for @resumeStructuredBadge.
  ///
  /// In en, this message translates to:
  /// **'Structured online resume'**
  String get resumeStructuredBadge;

  /// No description provided for @resumePlainTextBadge.
  ///
  /// In en, this message translates to:
  /// **'Online text resume'**
  String get resumePlainTextBadge;

  /// No description provided for @resumeFieldProfile.
  ///
  /// In en, this message translates to:
  /// **'Profile'**
  String get resumeFieldProfile;

  /// No description provided for @resumeFieldCityStatus.
  ///
  /// In en, this message translates to:
  /// **'City & status'**
  String get resumeFieldCityStatus;

  /// No description provided for @resumeFieldCompany.
  ///
  /// In en, this message translates to:
  /// **'Company'**
  String get resumeFieldCompany;

  /// No description provided for @resumeFieldTitleSalary.
  ///
  /// In en, this message translates to:
  /// **'Role & salary'**
  String get resumeFieldTitleSalary;

  /// No description provided for @resumeFieldJobWant.
  ///
  /// In en, this message translates to:
  /// **'Target role: '**
  String get resumeFieldJobWant;

  /// No description provided for @resumeSectionEducation.
  ///
  /// In en, this message translates to:
  /// **'Education'**
  String get resumeSectionEducation;

  /// No description provided for @resumeSectionWork.
  ///
  /// In en, this message translates to:
  /// **'Work experience'**
  String get resumeSectionWork;

  /// No description provided for @resumeFullTextHint.
  ///
  /// In en, this message translates to:
  /// **'Full text'**
  String get resumeFullTextHint;

  /// No description provided for @resumeSectionProjects.
  ///
  /// In en, this message translates to:
  /// **'Projects'**
  String get resumeSectionProjects;

  /// No description provided for @resumeSectionSkillsSelf.
  ///
  /// In en, this message translates to:
  /// **'Skills & summary'**
  String get resumeSectionSkillsSelf;

  /// No description provided for @resumeSectionRawText.
  ///
  /// In en, this message translates to:
  /// **'Online resume text'**
  String get resumeSectionRawText;

  /// No description provided for @resumeNoOnlineContent.
  ///
  /// In en, this message translates to:
  /// **'No online resume content available.'**
  String get resumeNoOnlineContent;

  /// No description provided for @dockAgree.
  ///
  /// In en, this message translates to:
  /// **'✓ Agree'**
  String get dockAgree;

  /// No description provided for @dockAgreeAi.
  ///
  /// In en, this message translates to:
  /// **'✓ Agree AI'**
  String get dockAgreeAi;

  /// No description provided for @dockReject.
  ///
  /// In en, this message translates to:
  /// **'✕ Reject'**
  String get dockReject;

  /// No description provided for @dockRescue.
  ///
  /// In en, this message translates to:
  /// **'↺ Rescue'**
  String get dockRescue;

  /// No description provided for @dockPushReady.
  ///
  /// In en, this message translates to:
  /// **'Push Zhiyu'**
  String get dockPushReady;

  /// No description provided for @dockPushLocked.
  ///
  /// In en, this message translates to:
  /// **'🔒 Push Zhiyu'**
  String get dockPushLocked;

  /// No description provided for @dockPushOpenBatch.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu batch ↗'**
  String get dockPushOpenBatch;

  /// No description provided for @dockPushUnknown.
  ///
  /// In en, this message translates to:
  /// **'⚠ Verify'**
  String get dockPushUnknown;

  /// No description provided for @calDefaultAgreeNote.
  ///
  /// In en, this message translates to:
  /// **'Agreed with AI screening'**
  String get calDefaultAgreeNote;

  /// No description provided for @calDefaultAgreeRejectNote.
  ///
  /// In en, this message translates to:
  /// **'Agreed with AI rejection'**
  String get calDefaultAgreeRejectNote;

  /// No description provided for @calDefaultRejectNote.
  ///
  /// In en, this message translates to:
  /// **'Marked not a fit'**
  String get calDefaultRejectNote;

  /// No description provided for @calDefaultRescueNote.
  ///
  /// In en, this message translates to:
  /// **'Rescued for review'**
  String get calDefaultRescueNote;

  /// No description provided for @calSyncedRoundToast.
  ///
  /// In en, this message translates to:
  /// **'Synced calibration to desktop review round'**
  String get calSyncedRoundToast;

  /// No description provided for @calSyncedLedgerToast.
  ///
  /// In en, this message translates to:
  /// **'Synced calibration to desktop talent pool ledger'**
  String get calSyncedLedgerToast;

  /// No description provided for @pushLockedNoOriginalToast.
  ///
  /// In en, this message translates to:
  /// **'Strategy 2 gate: verify original attachment on desktop before pushing to Zhiyu'**
  String get pushLockedNoOriginalToast;

  /// No description provided for @pushUnknownLockedToast.
  ///
  /// In en, this message translates to:
  /// **'Push result unconfirmed (exit code 4). Locked to prevent duplicates—verify in Zhiyu first.'**
  String get pushUnknownLockedToast;

  /// No description provided for @viewerWatermarkDefaultUser.
  ///
  /// In en, this message translates to:
  /// **'Internal Review'**
  String get viewerWatermarkDefaultUser;

  /// No description provided for @viewerWordProtectLabel.
  ///
  /// In en, this message translates to:
  /// **'Word anti-leak protection'**
  String get viewerWordProtectLabel;

  /// No description provided for @viewerPageIndicator.
  ///
  /// In en, this message translates to:
  /// **'Page {current} / {total}'**
  String viewerPageIndicator(int current, int total);

  /// No description provided for @viewerCache304Badge.
  ///
  /// In en, this message translates to:
  /// **'304 cached'**
  String get viewerCache304Badge;

  /// No description provided for @viewerSecurityStrip.
  ///
  /// In en, this message translates to:
  /// **'Sandbox viewer · system share & export disabled'**
  String get viewerSecurityStrip;

  /// No description provided for @viewerCacheTtlBadge.
  ///
  /// In en, this message translates to:
  /// **'Auto-wipe >5m bg'**
  String get viewerCacheTtlBadge;

  /// No description provided for @viewerPrivacyCurtainText.
  ///
  /// In en, this message translates to:
  /// **'Resume privacy protection'**
  String get viewerPrivacyCurtainText;

  /// No description provided for @viewerWordUnsupportedTitle.
  ///
  /// In en, this message translates to:
  /// **'Word originals are not rendered natively on mobile'**
  String get viewerWordUnsupportedTitle;

  /// No description provided for @viewerWordUnsupportedBody.
  ///
  /// In en, this message translates to:
  /// **'File: {filename} ({size})\nTo prevent resume PII leakage, opening in external apps is disabled. Return to read the full online resume.'**
  String viewerWordUnsupportedBody(String filename, String size);

  /// No description provided for @viewerBackToOnlineResume.
  ///
  /// In en, this message translates to:
  /// **'Back to online resume'**
  String get viewerBackToOnlineResume;

  /// No description provided for @viewerTooLargeTitle.
  ///
  /// In en, this message translates to:
  /// **'Attachment exceeds 30MB safety limit'**
  String get viewerTooLargeTitle;

  /// No description provided for @viewerDownloadFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to load original attachment'**
  String get viewerDownloadFailed;

  /// No description provided for @viewerRetryDownload.
  ///
  /// In en, this message translates to:
  /// **'Retry download'**
  String get viewerRetryDownload;

  /// No description provided for @viewerStreamingTitle.
  ///
  /// In en, this message translates to:
  /// **'Streaming encrypted original…'**
  String get viewerStreamingTitle;

  /// No description provided for @viewerStreamingProgress.
  ///
  /// In en, this message translates to:
  /// **'Streaming {pct} · {loaded}'**
  String viewerStreamingProgress(String pct, String loaded);

  /// No description provided for @viewerCancelDownload.
  ///
  /// In en, this message translates to:
  /// **'Cancel'**
  String get viewerCancelDownload;

  /// No description provided for @viewerRenderFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed to render page'**
  String get viewerRenderFailed;

  /// No description provided for @reasonSheetTitleReject.
  ///
  /// In en, this message translates to:
  /// **'Reject “{name}”'**
  String reasonSheetTitleReject(String name);

  /// No description provided for @reasonSheetTitleRescue.
  ///
  /// In en, this message translates to:
  /// **'Rescue “{name}”'**
  String reasonSheetTitleRescue(String name);

  /// No description provided for @reasonSheetSubRound.
  ///
  /// In en, this message translates to:
  /// **'Syncs to desktop review round for job profile calibration'**
  String get reasonSheetSubRound;

  /// No description provided for @reasonSheetSubLedger.
  ///
  /// In en, this message translates to:
  /// **'Direct entry (no round): syncs directly to desktop talent pool ledger'**
  String get reasonSheetSubLedger;

  /// No description provided for @reasonQuickChipsLabel.
  ///
  /// In en, this message translates to:
  /// **'Quick calibration reasons'**
  String get reasonQuickChipsLabel;

  /// No description provided for @reasonRejectIndustry.
  ///
  /// In en, this message translates to:
  /// **'Industry mismatch'**
  String get reasonRejectIndustry;

  /// No description provided for @reasonRejectExperience.
  ///
  /// In en, this message translates to:
  /// **'Insufficient core experience'**
  String get reasonRejectExperience;

  /// No description provided for @reasonRejectEducation.
  ///
  /// In en, this message translates to:
  /// **'Education mismatch'**
  String get reasonRejectEducation;

  /// No description provided for @reasonRejectSalary.
  ///
  /// In en, this message translates to:
  /// **'Salary expectation too high'**
  String get reasonRejectSalary;

  /// No description provided for @reasonRejectLocation.
  ///
  /// In en, this message translates to:
  /// **'Location mismatch'**
  String get reasonRejectLocation;

  /// No description provided for @reasonRejectManagement.
  ///
  /// In en, this message translates to:
  /// **'Lacks cross-team leadership'**
  String get reasonRejectManagement;

  /// No description provided for @reasonRescueTechMatch.
  ///
  /// In en, this message translates to:
  /// **'Strong core tech match'**
  String get reasonRescueTechMatch;

  /// No description provided for @reasonRescueTransferable.
  ///
  /// In en, this message translates to:
  /// **'Strong transferable background'**
  String get reasonRescueTransferable;

  /// No description provided for @reasonRescueAiMisread.
  ///
  /// In en, this message translates to:
  /// **'AI misread education/years'**
  String get reasonRescueAiMisread;

  /// No description provided for @reasonRescueStrongProjects.
  ///
  /// In en, this message translates to:
  /// **'High-impact project record'**
  String get reasonRescueStrongProjects;

  /// No description provided for @reasonCustomLabel.
  ///
  /// In en, this message translates to:
  /// **'One-line custom reason (optional)'**
  String get reasonCustomLabel;

  /// No description provided for @reasonCustomPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'e.g. Strong hands-on depth, lacks cross-team ownership…'**
  String get reasonCustomPlaceholder;

  /// No description provided for @reasonSaveSyncBtn.
  ///
  /// In en, this message translates to:
  /// **'Save & sync to desktop'**
  String get reasonSaveSyncBtn;

  /// No description provided for @reasonSubmitWithoutNoteBtn.
  ///
  /// In en, this message translates to:
  /// **'Submit without reason'**
  String get reasonSubmitWithoutNoteBtn;

  /// No description provided for @pushSheetTitle.
  ///
  /// In en, this message translates to:
  /// **'Push to Zhiyu (confirm)'**
  String get pushSheetTitle;

  /// No description provided for @pushSheetSubtitle.
  ///
  /// In en, this message translates to:
  /// **'Strategy 2 gate: verified original + real OneID reviewers + idempotent request'**
  String get pushSheetSubtitle;

  /// No description provided for @pushVerifiedOriginalBadge.
  ///
  /// In en, this message translates to:
  /// **'✓ Verified original attachment'**
  String get pushVerifiedOriginalBadge;

  /// No description provided for @pushAuthRequiredTitle.
  ///
  /// In en, this message translates to:
  /// **'Desktop Zhiyu authorization required (ZHIYU_AUTH_REQUIRED)'**
  String get pushAuthRequiredTitle;

  /// No description provided for @pushAuthRequiredBody.
  ///
  /// In en, this message translates to:
  /// **'Complete OneID authorization on Desktop DSH → Zhiyu tab first, then tap retry below.'**
  String get pushAuthRequiredBody;

  /// No description provided for @pushRetryAuthCheck.
  ///
  /// In en, this message translates to:
  /// **'Retry authorization check'**
  String get pushRetryAuthCheck;

  /// No description provided for @pushBatchTitleLabel.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu batch title'**
  String get pushBatchTitleLabel;

  /// No description provided for @pushReviewersLabel.
  ///
  /// In en, this message translates to:
  /// **'Select real OneID reviewers'**
  String get pushReviewersLabel;

  /// No description provided for @pushSelectedReviewersCount.
  ///
  /// In en, this message translates to:
  /// **'{count} selected'**
  String pushSelectedReviewersCount(int count);

  /// No description provided for @pushReviewerSearchHint.
  ///
  /// In en, this message translates to:
  /// **'Search by name, department, employee no…'**
  String get pushReviewerSearchHint;

  /// No description provided for @pushNoReviewersMatched.
  ///
  /// In en, this message translates to:
  /// **'No matching OneID reviewers'**
  String get pushNoReviewersMatched;

  /// No description provided for @pushRecommendNoteLabel.
  ///
  /// In en, this message translates to:
  /// **'Recommendation preview'**
  String get pushRecommendNoteLabel;

  /// No description provided for @pushConfirmBtn.
  ///
  /// In en, this message translates to:
  /// **'Confirm push to Zhiyu'**
  String get pushConfirmBtn;

  /// No description provided for @pushSuccessTitle.
  ///
  /// In en, this message translates to:
  /// **'Pushed to Zhiyu'**
  String get pushSuccessTitle;

  /// No description provided for @pushSuccessBody.
  ///
  /// In en, this message translates to:
  /// **'Candidate “{name}” and verified original attachment have been submitted to Zhiyu.'**
  String pushSuccessBody(String name);

  /// No description provided for @pushSuccessBatchLabel.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu batch: #{batchId}'**
  String pushSuccessBatchLabel(String batchId);

  /// No description provided for @pushOpenInZhiyuCta.
  ///
  /// In en, this message translates to:
  /// **'View batch in Zhiyu →'**
  String get pushOpenInZhiyuCta;

  /// No description provided for @pushContinueCalibrationCta.
  ///
  /// In en, this message translates to:
  /// **'Continue calibrating'**
  String get pushContinueCalibrationCta;

  /// No description provided for @appUpdateRowTitle.
  ///
  /// In en, this message translates to:
  /// **'Version & Updates'**
  String get appUpdateRowTitle;

  /// No description provided for @appUpdateChecking.
  ///
  /// In en, this message translates to:
  /// **'Checking for updates…'**
  String get appUpdateChecking;

  /// No description provided for @appUpdateFoundBadge.
  ///
  /// In en, this message translates to:
  /// **'New v{version}'**
  String appUpdateFoundBadge(String version);

  /// No description provided for @appUpdateUpToDate.
  ///
  /// In en, this message translates to:
  /// **'You’re up to date ({version})'**
  String appUpdateUpToDate(String version);

  /// No description provided for @appUpdateCheckFailed.
  ///
  /// In en, this message translates to:
  /// **'Could not check for updates. Try again later.'**
  String get appUpdateCheckFailed;

  /// No description provided for @appUpdateOptionalTitle.
  ///
  /// In en, this message translates to:
  /// **'Update available'**
  String get appUpdateOptionalTitle;

  /// No description provided for @appUpdateForceTitle.
  ///
  /// In en, this message translates to:
  /// **'Update required'**
  String get appUpdateForceTitle;

  /// No description provided for @appUpdateForceSubtitle.
  ///
  /// In en, this message translates to:
  /// **'This version is no longer supported. Please update to continue.'**
  String get appUpdateForceSubtitle;

  /// No description provided for @appUpdateVersionTransition.
  ///
  /// In en, this message translates to:
  /// **'{current} → {latest}'**
  String appUpdateVersionTransition(String current, String latest);

  /// No description provided for @appUpdateSizeLabel.
  ///
  /// In en, this message translates to:
  /// **'Package size: {size}'**
  String appUpdateSizeLabel(String size);

  /// No description provided for @appUpdateChangelogTitle.
  ///
  /// In en, this message translates to:
  /// **'What’s new'**
  String get appUpdateChangelogTitle;

  /// No description provided for @appUpdateDefaultChangelog.
  ///
  /// In en, this message translates to:
  /// **'Includes stability improvements and bug fixes.'**
  String get appUpdateDefaultChangelog;

  /// No description provided for @appUpdateNowBtn.
  ///
  /// In en, this message translates to:
  /// **'Update now'**
  String get appUpdateNowBtn;

  /// No description provided for @appUpdateLaterBtn.
  ///
  /// In en, this message translates to:
  /// **'Later'**
  String get appUpdateLaterBtn;

  /// No description provided for @appUpdateRetryBtn.
  ///
  /// In en, this message translates to:
  /// **'Try again'**
  String get appUpdateRetryBtn;

  /// No description provided for @appUpdateCancelDownloadBtn.
  ///
  /// In en, this message translates to:
  /// **'Cancel download'**
  String get appUpdateCancelDownloadBtn;

  /// No description provided for @appUpdateDownloading.
  ///
  /// In en, this message translates to:
  /// **'Downloading update…'**
  String get appUpdateDownloading;

  /// No description provided for @appUpdateVerifying.
  ///
  /// In en, this message translates to:
  /// **'Verifying package integrity…'**
  String get appUpdateVerifying;

  /// No description provided for @appUpdatePermissionHint.
  ///
  /// In en, this message translates to:
  /// **'Allow DSH Bots to install unknown apps in system settings, then return and tap Continue install.'**
  String get appUpdatePermissionHint;

  /// No description provided for @appUpdateOpenSettingsBtn.
  ///
  /// In en, this message translates to:
  /// **'Open install settings'**
  String get appUpdateOpenSettingsBtn;

  /// No description provided for @appUpdateContinueInstallBtn.
  ///
  /// In en, this message translates to:
  /// **'Continue install'**
  String get appUpdateContinueInstallBtn;

  /// No description provided for @appUpdateIosOtaHint.
  ///
  /// In en, this message translates to:
  /// **'System installation has been triggered. If no prompt appeared, tap Open install page in Safari.'**
  String get appUpdateIosOtaHint;

  /// No description provided for @appUpdateIosOpenSafariBtn.
  ///
  /// In en, this message translates to:
  /// **'Open install page in Safari'**
  String get appUpdateIosOpenSafariBtn;

  /// No description provided for @appUpdateIosTestFlightHint.
  ///
  /// In en, this message translates to:
  /// **'Opened TestFlight. Tap Update there to finish.'**
  String get appUpdateIosTestFlightHint;

  /// No description provided for @appUpdateErrorChecksum.
  ///
  /// In en, this message translates to:
  /// **'Package SHA-256 verification failed. The corrupted file was deleted; please try again.'**
  String get appUpdateErrorChecksum;

  /// No description provided for @appUpdateErrorNetwork.
  ///
  /// In en, this message translates to:
  /// **'Network error. Check your connection and try again.'**
  String get appUpdateErrorNetwork;

  /// No description provided for @appUpdateErrorInstall.
  ///
  /// In en, this message translates to:
  /// **'Could not launch the system installer. Please try again.'**
  String get appUpdateErrorInstall;

  /// No description provided for @appUpdateErrorLaunch.
  ///
  /// In en, this message translates to:
  /// **'Could not open the install link. Please try again.'**
  String get appUpdateErrorLaunch;

  /// No description provided for @appUpdateErrorGeneric.
  ///
  /// In en, this message translates to:
  /// **'Update failed: {detail}'**
  String appUpdateErrorGeneric(String detail);

  /// No description provided for @appUpdateSignOutEscape.
  ///
  /// In en, this message translates to:
  /// **'Sign out'**
  String get appUpdateSignOutEscape;

  /// No description provided for @pushRecommendedJobLabel.
  ///
  /// In en, this message translates to:
  /// **'Target recommended job (cross-job supported)'**
  String get pushRecommendedJobLabel;

  /// No description provided for @pushRecommendedJobHint.
  ///
  /// In en, this message translates to:
  /// **'Type or pick an active / configured job…'**
  String get pushRecommendedJobHint;

  /// No description provided for @pushCrossJobBadge.
  ///
  /// In en, this message translates to:
  /// **'Cross-job'**
  String get pushCrossJobBadge;

  /// No description provided for @pushResetOriginalJob.
  ///
  /// In en, this message translates to:
  /// **'Reset job'**
  String get pushResetOriginalJob;

  /// No description provided for @pushCrossJobHint.
  ///
  /// In en, this message translates to:
  /// **'From “{from}” → “{to}”; creates a new Zhiyu batch with source traceability'**
  String pushCrossJobHint(String from, String to);

  /// No description provided for @pushTitleManualKept.
  ///
  /// In en, this message translates to:
  /// **'Custom title kept'**
  String get pushTitleManualKept;

  /// No description provided for @pushJobStatusActive.
  ///
  /// In en, this message translates to:
  /// **'Active'**
  String get pushJobStatusActive;

  /// No description provided for @pushCrossJobAutoNoteHint.
  ///
  /// In en, this message translates to:
  /// **'Source platform & original job traceability will be appended automatically'**
  String get pushCrossJobAutoNoteHint;

  /// No description provided for @pushSelectedReviewersEmptyHint.
  ///
  /// In en, this message translates to:
  /// **'None selected — search repeatedly to add multiple reviewers'**
  String get pushSelectedReviewersEmptyHint;

  /// No description provided for @pushRecentReviewersHeader.
  ///
  /// In en, this message translates to:
  /// **'Recent reviewers (multi-select)'**
  String get pushRecentReviewersHeader;

  /// No description provided for @pushReviewerSearchGuide.
  ///
  /// In en, this message translates to:
  /// **'Search by name, dept, or employee no (multi-select supported)'**
  String get pushReviewerSearchGuide;

  /// No description provided for @pushClearAllReviewers.
  ///
  /// In en, this message translates to:
  /// **'Clear'**
  String get pushClearAllReviewers;

  /// No description provided for @pushConfirmBtnWithReviewers.
  ///
  /// In en, this message translates to:
  /// **'Confirm push ({count} reviewers)'**
  String pushConfirmBtnWithReviewers(int count);

  /// No description provided for @detailTabAttachment.
  ///
  /// In en, this message translates to:
  /// **'Original'**
  String get detailTabAttachment;

  /// No description provided for @detailTabTextAi.
  ///
  /// In en, this message translates to:
  /// **'Text & AI'**
  String get detailTabTextAi;

  /// No description provided for @detailOnlineOnlyTag.
  ///
  /// In en, this message translates to:
  /// **'Online only'**
  String get detailOnlineOnlyTag;

  /// No description provided for @detailSwitchToTextAi.
  ///
  /// In en, this message translates to:
  /// **'View Text & AI summary'**
  String get detailSwitchToTextAi;

  /// No description provided for @segmentAiPhone.
  ///
  /// In en, this message translates to:
  /// **'AI Phone'**
  String get segmentAiPhone;

  /// No description provided for @aiPhoneKpiCalling.
  ///
  /// In en, this message translates to:
  /// **'Calling'**
  String get aiPhoneKpiCalling;

  /// No description provided for @aiPhoneKpiConnected.
  ///
  /// In en, this message translates to:
  /// **'Connected'**
  String get aiPhoneKpiConnected;

  /// No description provided for @aiPhoneKpiUnreached.
  ///
  /// In en, this message translates to:
  /// **'Unreached'**
  String get aiPhoneKpiUnreached;

  /// No description provided for @aiPhoneFilterAll.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get aiPhoneFilterAll;

  /// No description provided for @aiPhoneFilterCalling.
  ///
  /// In en, this message translates to:
  /// **'Calling'**
  String get aiPhoneFilterCalling;

  /// No description provided for @aiPhoneFilterConnected.
  ///
  /// In en, this message translates to:
  /// **'Connected'**
  String get aiPhoneFilterConnected;

  /// No description provided for @aiPhoneFilterUnreached.
  ///
  /// In en, this message translates to:
  /// **'Unreached'**
  String get aiPhoneFilterUnreached;

  /// No description provided for @aiPhoneStatusCalling.
  ///
  /// In en, this message translates to:
  /// **'Calling'**
  String get aiPhoneStatusCalling;

  /// No description provided for @aiPhoneStatusConnected.
  ///
  /// In en, this message translates to:
  /// **'Connected'**
  String get aiPhoneStatusConnected;

  /// No description provided for @aiPhoneStatusUnreached.
  ///
  /// In en, this message translates to:
  /// **'Unreached'**
  String get aiPhoneStatusUnreached;

  /// No description provided for @aiPhoneStatusUnknown.
  ///
  /// In en, this message translates to:
  /// **'Verify'**
  String get aiPhoneStatusUnknown;

  /// No description provided for @aiPhoneStatusFailed.
  ///
  /// In en, this message translates to:
  /// **'Failed'**
  String get aiPhoneStatusFailed;

  /// No description provided for @aiPhoneWindowIn.
  ///
  /// In en, this message translates to:
  /// **'09:00–21:00 Active'**
  String get aiPhoneWindowIn;

  /// No description provided for @aiPhoneWindowOut.
  ///
  /// In en, this message translates to:
  /// **'21:00–09:00 Quiet'**
  String get aiPhoneWindowOut;

  /// No description provided for @aiPhoneEmptyTitle.
  ///
  /// In en, this message translates to:
  /// **'No AI phone calls yet'**
  String get aiPhoneEmptyTitle;

  /// No description provided for @aiPhoneEmptyBody.
  ///
  /// In en, this message translates to:
  /// **'Start single-candidate AI calls on your desktop Beisen workbench or via @beisen; completed summaries sync here automatically.'**
  String get aiPhoneEmptyBody;

  /// No description provided for @aiPhoneOfflineTitle.
  ///
  /// In en, this message translates to:
  /// **'Computer “{name}” is offline'**
  String aiPhoneOfflineTitle(String name);

  /// No description provided for @aiPhoneOfflineBody.
  ///
  /// In en, this message translates to:
  /// **'AI Phone readback requires your paired desktop DSH to be online. Zhiyu remains 24×7 directly available.'**
  String get aiPhoneOfflineBody;

  /// No description provided for @aiPhoneOfflineLastSynced.
  ///
  /// In en, this message translates to:
  /// **'Last synced: {time}'**
  String aiPhoneOfflineLastSynced(String time);

  /// No description provided for @aiPhoneOfflineNeverSynced.
  ///
  /// In en, this message translates to:
  /// **'Last synced: Not synced in this session'**
  String get aiPhoneOfflineNeverSynced;

  /// No description provided for @aiPhoneOfflineGoZhiyuCta.
  ///
  /// In en, this message translates to:
  /// **'Open Zhiyu (24×7 available)'**
  String get aiPhoneOfflineGoZhiyuCta;

  /// No description provided for @aiPhoneOfflineRetryCta.
  ///
  /// In en, this message translates to:
  /// **'Retry computer link'**
  String get aiPhoneOfflineRetryCta;

  /// No description provided for @aiPhoneOfflineCachedHeader.
  ///
  /// In en, this message translates to:
  /// **'Last cached snapshot (read-only · {count})'**
  String aiPhoneOfflineCachedHeader(int count);

  /// No description provided for @aiPhoneUpgradeTitle.
  ///
  /// In en, this message translates to:
  /// **'Desktop DSH upgrade needed'**
  String get aiPhoneUpgradeTitle;

  /// No description provided for @aiPhoneUpgradeBody.
  ///
  /// In en, this message translates to:
  /// **'“{name}” does not yet expose the AI Phone readback bridge. Upgrade desktop DSH to view call summaries on mobile.'**
  String aiPhoneUpgradeBody(String name);

  /// No description provided for @aiPhoneDetailTitle.
  ///
  /// In en, this message translates to:
  /// **'Call Details'**
  String get aiPhoneDetailTitle;

  /// No description provided for @aiPhoneRefreshReadback.
  ///
  /// In en, this message translates to:
  /// **'Refresh readback'**
  String get aiPhoneRefreshReadback;

  /// No description provided for @aiPhoneFollowUpBeisen.
  ///
  /// In en, this message translates to:
  /// **'Follow up in @beisen'**
  String get aiPhoneFollowUpBeisen;

  /// No description provided for @aiPhoneReadbackCacheHit.
  ///
  /// In en, this message translates to:
  /// **'Loaded from GetTaskHistoryV2 cache · 0 writes · 0 redials'**
  String get aiPhoneReadbackCacheHit;

  /// No description provided for @aiPhoneReadbackPulled.
  ///
  /// In en, this message translates to:
  /// **'Refreshed call readback · 0 redials'**
  String get aiPhoneReadbackPulled;

  /// No description provided for @aiPhoneReadbackFailed.
  ///
  /// In en, this message translates to:
  /// **'Readback refresh failed: {detail}'**
  String aiPhoneReadbackFailed(String detail);

  /// No description provided for @aiPhoneSlotMismatchTitle.
  ///
  /// In en, this message translates to:
  /// **'Selected slot differs from offered slots — HR verify'**
  String get aiPhoneSlotMismatchTitle;

  /// No description provided for @aiPhoneSlotMatchedBadge.
  ///
  /// In en, this message translates to:
  /// **'Matched preflight slot'**
  String get aiPhoneSlotMatchedBadge;

  /// No description provided for @aiPhoneCallingBannerTitle.
  ///
  /// In en, this message translates to:
  /// **'AIRecruiter call in progress · polling every 12s (0 redials)'**
  String get aiPhoneCallingBannerTitle;

  /// No description provided for @aiPhoneCallingBannerBody.
  ///
  /// In en, this message translates to:
  /// **'Summary will auto-sync and notify @beisen once the call ends.'**
  String get aiPhoneCallingBannerBody;

  /// No description provided for @aiPhoneUnknownBannerTitle.
  ///
  /// In en, this message translates to:
  /// **'Status unverified (outcome_unknown) · locked against redial'**
  String get aiPhoneUnknownBannerTitle;

  /// No description provided for @aiPhoneUnknownBannerBody.
  ///
  /// In en, this message translates to:
  /// **'Tap “Refresh readback” below for read-only reconciliation.'**
  String get aiPhoneUnknownBannerBody;

  /// No description provided for @aiPhoneUnreachedBannerTitle.
  ///
  /// In en, this message translates to:
  /// **'Candidate did not answer · 0 auto-redials'**
  String get aiPhoneUnreachedBannerTitle;

  /// No description provided for @aiPhoneUnreachedBannerBody.
  ///
  /// In en, this message translates to:
  /// **'Follow up via @beisen if you want to confirm a new time window.'**
  String get aiPhoneUnreachedBannerBody;

  /// No description provided for @aiPhoneSummaryTitle.
  ///
  /// In en, this message translates to:
  /// **'AI Call Summary'**
  String get aiPhoneSummaryTitle;

  /// No description provided for @aiPhoneSummaryEmpty.
  ///
  /// In en, this message translates to:
  /// **'No structured summary available yet. Tap “Refresh readback” below to check.'**
  String get aiPhoneSummaryEmpty;

  /// No description provided for @aiPhoneCitationsTitle.
  ///
  /// In en, this message translates to:
  /// **'Transcript Citations'**
  String get aiPhoneCitationsTitle;

  /// No description provided for @aiPhoneAuditTitle.
  ///
  /// In en, this message translates to:
  /// **'Read-only Audit Trail (1 dial max · 0 retries)'**
  String get aiPhoneAuditTitle;

  /// No description provided for @aiPhonePushedToBeisenBadge.
  ///
  /// In en, this message translates to:
  /// **'Auto-pushed to @beisen'**
  String get aiPhonePushedToBeisenBadge;

  /// No description provided for @aiPhoneBotMissingFallback.
  ///
  /// In en, this message translates to:
  /// **'@beisen is not configured on this computer; opened @zp instead.'**
  String get aiPhoneBotMissingFallback;

  /// No description provided for @aiPhoneNoChatBotAvailable.
  ///
  /// In en, this message translates to:
  /// **'No @beisen or @zp bot found on this computer.'**
  String get aiPhoneNoChatBotAvailable;

  /// No description provided for @recruitingZhiyuInterview.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu · Interview'**
  String get recruitingZhiyuInterview;

  /// No description provided for @recruitingZhiyuReject.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu · Reject'**
  String get recruitingZhiyuReject;

  /// No description provided for @recruitingZhiyuHold.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu · Hold'**
  String get recruitingZhiyuHold;

  /// No description provided for @recruitingZhiyuPending.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu · Pending'**
  String get recruitingZhiyuPending;

  /// No description provided for @recruitingZhiyuCardTitle.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu Business Screening'**
  String get recruitingZhiyuCardTitle;

  /// No description provided for @recruitingZhiyuNoNote.
  ///
  /// In en, this message translates to:
  /// **'No reviewer comment'**
  String get recruitingZhiyuNoNote;

  /// No description provided for @recruitingZhiyuPendingHint.
  ///
  /// In en, this message translates to:
  /// **'Waiting for hiring manager review in Zhiyu'**
  String get recruitingZhiyuPendingHint;

  /// No description provided for @recruitingZhiyuRefreshTooltip.
  ///
  /// In en, this message translates to:
  /// **'Refresh Zhiyu screening results'**
  String get recruitingZhiyuRefreshTooltip;

  /// No description provided for @recruitingZhiyuSyncing.
  ///
  /// In en, this message translates to:
  /// **'Syncing Zhiyu results…'**
  String get recruitingZhiyuSyncing;

  /// No description provided for @recruitingZhiyuDegradedAuth.
  ///
  /// In en, this message translates to:
  /// **'Desktop Zhiyu login expired; showing cached results'**
  String get recruitingZhiyuDegradedAuth;

  /// No description provided for @recruitingZhiyuDegradedOffline.
  ///
  /// In en, this message translates to:
  /// **'Zhiyu unreachable; showing cached results'**
  String get recruitingZhiyuDegradedOffline;

  /// No description provided for @recruitingZhiyuOpenBatch.
  ///
  /// In en, this message translates to:
  /// **'Open batch in Zhiyu'**
  String get recruitingZhiyuOpenBatch;

  /// No description provided for @recruitingOfflineCachedSnapshotToggle.
  ///
  /// In en, this message translates to:
  /// **'View last cached snapshot (read-only · {count})'**
  String recruitingOfflineCachedSnapshotToggle(int count);

  /// No description provided for @recruitingOfflineCachedSnapshotHide.
  ///
  /// In en, this message translates to:
  /// **'Hide cached snapshot'**
  String get recruitingOfflineCachedSnapshotHide;

  /// No description provided for @recruitingOfflineLastSynced.
  ///
  /// In en, this message translates to:
  /// **'Last synced: {time}'**
  String recruitingOfflineLastSynced(String time);

  /// No description provided for @recruitingAllAccounts.
  ///
  /// In en, this message translates to:
  /// **'All accounts'**
  String get recruitingAllAccounts;

  /// No description provided for @recruitingPrimaryAccountFallback.
  ///
  /// In en, this message translates to:
  /// **'Primary'**
  String get recruitingPrimaryAccountFallback;

  /// No description provided for @recruitingAccountLoggedOut.
  ///
  /// In en, this message translates to:
  /// **'Logged out'**
  String get recruitingAccountLoggedOut;

  /// No description provided for @recruitingAccountLoggedOutEmptyTitle.
  ///
  /// In en, this message translates to:
  /// **'{account} is logged out'**
  String recruitingAccountLoggedOutEmptyTitle(String account);

  /// No description provided for @recruitingAccountLoggedOutEmptyBody.
  ///
  /// In en, this message translates to:
  /// **'Sign in to this account slot on your desktop DSH client to sync candidates.'**
  String get recruitingAccountLoggedOutEmptyBody;

  /// No description provided for @jobPromptsTitle.
  ///
  /// In en, this message translates to:
  /// **'Screening Criteria'**
  String get jobPromptsTitle;

  /// No description provided for @jobPromptsEntryManage.
  ///
  /// In en, this message translates to:
  /// **'Manage'**
  String get jobPromptsEntryManage;

  /// No description provided for @jobPromptsEntryNeedsAttention.
  ///
  /// In en, this message translates to:
  /// **'{count} active need attention'**
  String jobPromptsEntryNeedsAttention(int count);

  /// No description provided for @jobPromptsEntryAllReady.
  ///
  /// In en, this message translates to:
  /// **'All active jobs ready'**
  String get jobPromptsEntryAllReady;

  /// No description provided for @jobPromptsEntryDirectJump.
  ///
  /// In en, this message translates to:
  /// **'Open “{job}” · {status}'**
  String jobPromptsEntryDirectJump(String job, String status);

  /// No description provided for @jobPromptsEntryAllLink.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get jobPromptsEntryAllLink;

  /// No description provided for @jobPromptsEntryLegacyHint.
  ///
  /// In en, this message translates to:
  /// **'Desktop plugin update needed'**
  String get jobPromptsEntryLegacyHint;

  /// No description provided for @jobPromptsEntryOfflineHint.
  ///
  /// In en, this message translates to:
  /// **'Computer offline · read-only'**
  String get jobPromptsEntryOfflineHint;

  /// No description provided for @jobPromptsSearchHint.
  ///
  /// In en, this message translates to:
  /// **'Search job title, keywords…'**
  String get jobPromptsSearchHint;

  /// No description provided for @jobPromptsFilterAll.
  ///
  /// In en, this message translates to:
  /// **'All'**
  String get jobPromptsFilterAll;

  /// No description provided for @jobPromptsFilterNeedsAttention.
  ///
  /// In en, this message translates to:
  /// **'Needs fix'**
  String get jobPromptsFilterNeedsAttention;

  /// No description provided for @jobPromptsFilterCalibrating.
  ///
  /// In en, this message translates to:
  /// **'Calibrating'**
  String get jobPromptsFilterCalibrating;

  /// No description provided for @jobPromptsFilterCalibrated.
  ///
  /// In en, this message translates to:
  /// **'Finalized'**
  String get jobPromptsFilterCalibrated;

  /// No description provided for @jobPromptsFilterOffline.
  ///
  /// In en, this message translates to:
  /// **'Offline'**
  String get jobPromptsFilterOffline;

  /// No description provided for @jobPromptsAllPlatforms.
  ///
  /// In en, this message translates to:
  /// **'All platforms'**
  String get jobPromptsAllPlatforms;

  /// No description provided for @jobPromptsStatusMissing.
  ///
  /// In en, this message translates to:
  /// **'Unconfigured'**
  String get jobPromptsStatusMissing;

  /// No description provided for @jobPromptsStatusDraft.
  ///
  /// In en, this message translates to:
  /// **'Draft'**
  String get jobPromptsStatusDraft;

  /// No description provided for @jobPromptsStatusCalibrating.
  ///
  /// In en, this message translates to:
  /// **'Calibrating'**
  String get jobPromptsStatusCalibrating;

  /// No description provided for @jobPromptsStatusCalibrated.
  ///
  /// In en, this message translates to:
  /// **'Finalized'**
  String get jobPromptsStatusCalibrated;

  /// No description provided for @jobPromptsLifecycleActive.
  ///
  /// In en, this message translates to:
  /// **'Active'**
  String get jobPromptsLifecycleActive;

  /// No description provided for @jobPromptsLifecycleOffline.
  ///
  /// In en, this message translates to:
  /// **'Offline'**
  String get jobPromptsLifecycleOffline;

  /// No description provided for @jobPromptsLifecycleUnknown.
  ///
  /// In en, this message translates to:
  /// **'Unknown'**
  String get jobPromptsLifecycleUnknown;

  /// No description provided for @jobPromptsQualityOk.
  ///
  /// In en, this message translates to:
  /// **'Ready · {chars} chars'**
  String jobPromptsQualityOk(int chars);

  /// No description provided for @jobPromptsQualityMissing.
  ///
  /// In en, this message translates to:
  /// **'No criteria · sourcing paused'**
  String get jobPromptsQualityMissing;

  /// No description provided for @jobPromptsQualityIncomplete.
  ///
  /// In en, this message translates to:
  /// **'Incomplete · {chars}/200 chars'**
  String jobPromptsQualityIncomplete(int chars);

  /// No description provided for @jobPromptsConflictBadge.
  ///
  /// In en, this message translates to:
  /// **'Duplicate conflict · merge on desktop'**
  String get jobPromptsConflictBadge;

  /// No description provided for @jobPromptsAutoPushBadge.
  ///
  /// In en, this message translates to:
  /// **'Auto-push ON'**
  String get jobPromptsAutoPushBadge;

  /// No description provided for @jobPromptsAutoPushReadOnlyBanner.
  ///
  /// In en, this message translates to:
  /// **'Auto-push to Zhiyu is ON ({count} reviewers) · edit settings on desktop'**
  String jobPromptsAutoPushReadOnlyBanner(int count);

  /// No description provided for @jobPromptsFeedbackReadyTag.
  ///
  /// In en, this message translates to:
  /// **'AI Suggest · {count} notes'**
  String jobPromptsFeedbackReadyTag(int count);

  /// No description provided for @jobPromptsOfflineBanner.
  ///
  /// In en, this message translates to:
  /// **'Computer offline · read-only snapshot (last synced {time}) · editing disabled'**
  String jobPromptsOfflineBanner(String time);

  /// No description provided for @jobPromptsOfflineBannerNoTime.
  ///
  /// In en, this message translates to:
  /// **'Computer offline · read-only snapshot · editing disabled'**
  String get jobPromptsOfflineBannerNoTime;

  /// No description provided for @jobPromptsUpgradeTitle.
  ///
  /// In en, this message translates to:
  /// **'Desktop plugin update needed'**
  String get jobPromptsUpgradeTitle;

  /// No description provided for @jobPromptsUpgradeBody.
  ///
  /// In en, this message translates to:
  /// **'“{name}” is running an older recruiting plugin that does not support editing screening criteria on mobile yet. Reviewing resumes and 24x7 Zhiyu continue to work normally.'**
  String jobPromptsUpgradeBody(String name);

  /// No description provided for @jobPromptsEmptyTitle.
  ///
  /// In en, this message translates to:
  /// **'No matching job criteria'**
  String get jobPromptsEmptyTitle;

  /// No description provided for @jobPromptsEmptyBody.
  ///
  /// In en, this message translates to:
  /// **'Adjust filters or sync active jobs on desktop to manage criteria here.'**
  String get jobPromptsEmptyBody;

  /// No description provided for @jobPromptsHistoryBtn.
  ///
  /// In en, this message translates to:
  /// **'History'**
  String get jobPromptsHistoryBtn;

  /// No description provided for @jobPromptsQualityGateReady.
  ///
  /// In en, this message translates to:
  /// **'Complete · ready to finalize'**
  String get jobPromptsQualityGateReady;

  /// No description provided for @jobPromptsQualityGateIncomplete.
  ///
  /// In en, this message translates to:
  /// **'Not ready to finalize'**
  String get jobPromptsQualityGateIncomplete;

  /// No description provided for @jobPromptsQualityGateMissing.
  ///
  /// In en, this message translates to:
  /// **'Missing screening criteria'**
  String get jobPromptsQualityGateMissing;

  /// No description provided for @jobPromptsCheckChars.
  ///
  /// In en, this message translates to:
  /// **'{chars}/200 chars'**
  String jobPromptsCheckChars(int chars);

  /// No description provided for @jobPromptsCheckCore.
  ///
  /// In en, this message translates to:
  /// **'Core reqs'**
  String get jobPromptsCheckCore;

  /// No description provided for @jobPromptsCheckExcl.
  ///
  /// In en, this message translates to:
  /// **'Exclusions'**
  String get jobPromptsCheckExcl;

  /// No description provided for @jobPromptsPromptSectionTitle.
  ///
  /// In en, this message translates to:
  /// **'Master Screening Criteria'**
  String get jobPromptsPromptSectionTitle;

  /// No description provided for @jobPromptsPromptPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'Describe core requirements, must-haves, transferable background, and explicit exclusion redlines (>=200 chars)…'**
  String get jobPromptsPromptPlaceholder;

  /// No description provided for @jobPromptsHideKeyboard.
  ///
  /// In en, this message translates to:
  /// **'Done'**
  String get jobPromptsHideKeyboard;

  /// No description provided for @jobPromptsKeywordsSectionTitle.
  ///
  /// In en, this message translates to:
  /// **'Platform Search Keywords'**
  String get jobPromptsKeywordsSectionTitle;

  /// No description provided for @jobPromptsKeywordsConfiguredCount.
  ///
  /// In en, this message translates to:
  /// **'{configured}/{total} platforms'**
  String jobPromptsKeywordsConfiguredCount(int configured, int total);

  /// No description provided for @jobPromptsKeywordsHint.
  ///
  /// In en, this message translates to:
  /// **'Separate with commas (up to 30)'**
  String get jobPromptsKeywordsHint;

  /// No description provided for @jobPromptsZhilianHint.
  ///
  /// In en, this message translates to:
  /// **'Single short skill words only (e.g. STM32, C/C++, RTOS)'**
  String get jobPromptsZhilianHint;

  /// No description provided for @jobPromptsZhilianWarn.
  ///
  /// In en, this message translates to:
  /// **'Zhilian search accepts 1 short keyword at a time. {count} multi-word or noise entries detected.'**
  String jobPromptsZhilianWarn(int count);

  /// No description provided for @jobPromptsZhilianCleanBtn.
  ///
  /// In en, this message translates to:
  /// **'Split into {count} short words'**
  String jobPromptsZhilianCleanBtn(int count);

  /// No description provided for @jobPromptsExcludedTitle.
  ///
  /// In en, this message translates to:
  /// **'Excluded Companies (Optional)'**
  String get jobPromptsExcludedTitle;

  /// No description provided for @jobPromptsExcludedCount.
  ///
  /// In en, this message translates to:
  /// **'{count}/50'**
  String jobPromptsExcludedCount(int count);

  /// No description provided for @jobPromptsExcludedHint.
  ///
  /// In en, this message translates to:
  /// **'Enter company name (>=2 chars)'**
  String get jobPromptsExcludedHint;

  /// No description provided for @jobPromptsExcludedAdd.
  ///
  /// In en, this message translates to:
  /// **'Add'**
  String get jobPromptsExcludedAdd;

  /// No description provided for @jobPromptsDockAiRefine.
  ///
  /// In en, this message translates to:
  /// **'AI Refine'**
  String get jobPromptsDockAiRefine;

  /// No description provided for @jobPromptsDockSave.
  ///
  /// In en, this message translates to:
  /// **'Save'**
  String get jobPromptsDockSave;

  /// No description provided for @jobPromptsDockFinalize.
  ///
  /// In en, this message translates to:
  /// **'Finalize'**
  String get jobPromptsDockFinalize;

  /// No description provided for @jobPromptsDockHandoff.
  ///
  /// In en, this message translates to:
  /// **'Send to @zp'**
  String get jobPromptsDockHandoff;

  /// No description provided for @jobPromptsOfflineDockNote.
  ///
  /// In en, this message translates to:
  /// **'Computer offline · read-only preview'**
  String get jobPromptsOfflineDockNote;

  /// No description provided for @jobPromptsLeaveTitle.
  ///
  /// In en, this message translates to:
  /// **'Unsaved changes'**
  String get jobPromptsLeaveTitle;

  /// No description provided for @jobPromptsLeaveBody.
  ///
  /// In en, this message translates to:
  /// **'You have unsaved edits to this job\'s screening criteria.'**
  String get jobPromptsLeaveBody;

  /// No description provided for @jobPromptsLeaveContinue.
  ///
  /// In en, this message translates to:
  /// **'Keep editing'**
  String get jobPromptsLeaveContinue;

  /// No description provided for @jobPromptsLeaveSave.
  ///
  /// In en, this message translates to:
  /// **'Save draft'**
  String get jobPromptsLeaveSave;

  /// No description provided for @jobPromptsLeaveDiscard.
  ///
  /// In en, this message translates to:
  /// **'Discard'**
  String get jobPromptsLeaveDiscard;

  /// No description provided for @jobPromptsShrinkTitle.
  ///
  /// In en, this message translates to:
  /// **'Protect complete criteria'**
  String get jobPromptsShrinkTitle;

  /// No description provided for @jobPromptsShrinkBody.
  ///
  /// In en, this message translates to:
  /// **'Existing criteria has {existing} effective chars, while your edit has only {incoming} chars (below 200 or missing exclusions). Keep core thresholds or confirm shrinking.'**
  String jobPromptsShrinkBody(int existing, int incoming);

  /// No description provided for @jobPromptsShrinkKeepEditing.
  ///
  /// In en, this message translates to:
  /// **'Keep completing'**
  String get jobPromptsShrinkKeepEditing;

  /// No description provided for @jobPromptsShrinkConfirm.
  ///
  /// In en, this message translates to:
  /// **'Confirm shrink'**
  String get jobPromptsShrinkConfirm;

  /// No description provided for @jobPromptsIncompleteTitle.
  ///
  /// In en, this message translates to:
  /// **'Criteria incomplete for finalization'**
  String get jobPromptsIncompleteTitle;

  /// No description provided for @jobPromptsIncompleteReturn.
  ///
  /// In en, this message translates to:
  /// **'Back to edit'**
  String get jobPromptsIncompleteReturn;

  /// No description provided for @jobPromptsConflictTitle.
  ///
  /// In en, this message translates to:
  /// **'Version conflict (latest v{current})'**
  String jobPromptsConflictTitle(int current);

  /// No description provided for @jobPromptsConflictBody.
  ///
  /// In en, this message translates to:
  /// **'This job was updated to v{current} elsewhere while you edited v{expected}. Load the latest version with your draft copied, or overwrite as a newer version (v{current} remains preserved in Version History and can be restored anytime).'**
  String jobPromptsConflictBody(int current, int expected);

  /// No description provided for @jobPromptsConflictLoadLatest.
  ///
  /// In en, this message translates to:
  /// **'Copy draft & load v{current}'**
  String jobPromptsConflictLoadLatest(int current);

  /// No description provided for @jobPromptsConflictOverwrite.
  ///
  /// In en, this message translates to:
  /// **'Overwrite as new version (keeps v{current} in history)'**
  String jobPromptsConflictOverwrite(int current);

  /// No description provided for @jobPromptsFinalizeSuccessTitle.
  ///
  /// In en, this message translates to:
  /// **'Criteria finalized (v{version})'**
  String jobPromptsFinalizeSuccessTitle(int version);

  /// No description provided for @jobPromptsFinalizeSuccessBody.
  ///
  /// In en, this message translates to:
  /// **'Saved as finalized standard. Desktop auto-push settings remain untouched. You can prefill a sourcing instruction for @zp (not sent automatically).'**
  String get jobPromptsFinalizeSuccessBody;

  /// No description provided for @jobPromptsFinalizeGoZp.
  ///
  /// In en, this message translates to:
  /// **'Sourcing in @zp'**
  String get jobPromptsFinalizeGoZp;

  /// No description provided for @jobPromptsFinalizeStay.
  ///
  /// In en, this message translates to:
  /// **'Stay here'**
  String get jobPromptsFinalizeStay;

  /// No description provided for @jobPromptsZpMissingFallback.
  ///
  /// In en, this message translates to:
  /// **'@zp bot was not found on this computer. Check your Bots list in Chat.'**
  String get jobPromptsZpMissingFallback;

  /// No description provided for @jobPromptsAiBadge.
  ///
  /// In en, this message translates to:
  /// **'AI Suggestion'**
  String get jobPromptsAiBadge;

  /// No description provided for @jobPromptsAiTitle.
  ///
  /// In en, this message translates to:
  /// **'AI Calibration Refine'**
  String get jobPromptsAiTitle;

  /// No description provided for @jobPromptsAiScopeNote.
  ///
  /// In en, this message translates to:
  /// **'Strictly scoped to this job and account (cross-job samples isolated).'**
  String get jobPromptsAiScopeNote;

  /// No description provided for @jobPromptsAiSampleSummary.
  ///
  /// In en, this message translates to:
  /// **'Total {total} notes · sending top {selected} (max 20)'**
  String jobPromptsAiSampleSummary(int total, int selected);

  /// No description provided for @jobPromptsAiSampleEmpty.
  ///
  /// In en, this message translates to:
  /// **'No calibration feedback recorded for this job yet. Review candidates or enter a direction hint below.'**
  String get jobPromptsAiSampleEmpty;

  /// No description provided for @jobPromptsAiExtraHintLabel.
  ///
  /// In en, this message translates to:
  /// **'Optional refinement hint'**
  String get jobPromptsAiExtraHintLabel;

  /// No description provided for @jobPromptsAiExtraHintPlaceholder.
  ///
  /// In en, this message translates to:
  /// **'e.g. Require hands-on mass production experience, exclude pure app-layer roles…'**
  String get jobPromptsAiExtraHintPlaceholder;

  /// No description provided for @jobPromptsAiGenerateBtn.
  ///
  /// In en, this message translates to:
  /// **'Generate AI Diff Preview'**
  String get jobPromptsAiGenerateBtn;

  /// No description provided for @jobPromptsAiGenerating.
  ///
  /// In en, this message translates to:
  /// **'Generating Diff preview…'**
  String get jobPromptsAiGenerating;

  /// No description provided for @jobPromptsAiPreviewNotice.
  ///
  /// In en, this message translates to:
  /// **'Preview only — nothing is saved until you confirm below.'**
  String get jobPromptsAiPreviewNotice;

  /// No description provided for @jobPromptsAiMergeKeywords.
  ///
  /// In en, this message translates to:
  /// **'Merge suggested platform keywords'**
  String get jobPromptsAiMergeKeywords;

  /// No description provided for @jobPromptsAiTabDiff.
  ///
  /// In en, this message translates to:
  /// **'Line Diff'**
  String get jobPromptsAiTabDiff;

  /// No description provided for @jobPromptsAiTabEdit.
  ///
  /// In en, this message translates to:
  /// **'Edit Final'**
  String get jobPromptsAiTabEdit;

  /// No description provided for @jobPromptsAiDiscard.
  ///
  /// In en, this message translates to:
  /// **'Discard'**
  String get jobPromptsAiDiscard;

  /// No description provided for @jobPromptsAiApplyDraft.
  ///
  /// In en, this message translates to:
  /// **'Save Draft'**
  String get jobPromptsAiApplyDraft;

  /// No description provided for @jobPromptsAiApplyFinalize.
  ///
  /// In en, this message translates to:
  /// **'Finalize'**
  String get jobPromptsAiApplyFinalize;

  /// No description provided for @jobPromptsAiNoInputError.
  ///
  /// In en, this message translates to:
  /// **'Mark at least 1 candidate in Calibration or enter a short refinement hint first.'**
  String get jobPromptsAiNoInputError;

  /// No description provided for @jobPromptsAiFailedHint.
  ///
  /// In en, this message translates to:
  /// **'Your existing screening criteria and hint were not modified.'**
  String get jobPromptsAiFailedHint;

  /// No description provided for @jobPromptsHistoryTitle.
  ///
  /// In en, this message translates to:
  /// **'Version History (Last 15)'**
  String get jobPromptsHistoryTitle;

  /// No description provided for @jobPromptsHistoryEmpty.
  ///
  /// In en, this message translates to:
  /// **'No saved revisions yet. Versions are recorded automatically on save.'**
  String get jobPromptsHistoryEmpty;

  /// No description provided for @jobPromptsHistoryCurrent.
  ///
  /// In en, this message translates to:
  /// **'Current'**
  String get jobPromptsHistoryCurrent;

  /// No description provided for @jobPromptsHistoryRollbackBtn.
  ///
  /// In en, this message translates to:
  /// **'Restore this version'**
  String get jobPromptsHistoryRollbackBtn;

  /// No description provided for @jobPromptsHistoryRollbackConfirmTitle.
  ///
  /// In en, this message translates to:
  /// **'Restore to v{version}?'**
  String jobPromptsHistoryRollbackConfirmTitle(int version);

  /// No description provided for @jobPromptsHistoryRollbackConfirmBody.
  ///
  /// In en, this message translates to:
  /// **'This creates a new version (v{next}) with v{version}\'s criteria and keywords. Your current version stays in history.'**
  String jobPromptsHistoryRollbackConfirmBody(int version, int next);

  /// No description provided for @jobPromptsSavedToast.
  ///
  /// In en, this message translates to:
  /// **'Saved criteria v{version}'**
  String jobPromptsSavedToast(int version);

  /// No description provided for @jobPromptsRolledBackToast.
  ///
  /// In en, this message translates to:
  /// **'Restored v{target} as new v{next}'**
  String jobPromptsRolledBackToast(int target, int next);

  /// No description provided for @recruitingLoadMoreBatches.
  ///
  /// In en, this message translates to:
  /// **'Load more batches ({remaining} remaining)'**
  String recruitingLoadMoreBatches(int remaining);

  /// No description provided for @recruitingLoadingMore.
  ///
  /// In en, this message translates to:
  /// **'Loading more batches…'**
  String get recruitingLoadingMore;

  /// No description provided for @recruitingAllBatchesLoaded.
  ///
  /// In en, this message translates to:
  /// **'All {total} batches loaded'**
  String recruitingAllBatchesLoaded(int total);

  /// No description provided for @jobPromptsLoadingDetail.
  ///
  /// In en, this message translates to:
  /// **'Loading criteria details…'**
  String get jobPromptsLoadingDetail;
}

class _AppLocalizationsDelegate
    extends LocalizationsDelegate<AppLocalizations> {
  const _AppLocalizationsDelegate();

  @override
  Future<AppLocalizations> load(Locale locale) {
    return SynchronousFuture<AppLocalizations>(lookupAppLocalizations(locale));
  }

  @override
  bool isSupported(Locale locale) =>
      <String>['en', 'zh'].contains(locale.languageCode);

  @override
  bool shouldReload(_AppLocalizationsDelegate old) => false;
}

AppLocalizations lookupAppLocalizations(Locale locale) {
  // Lookup logic when only language code is specified.
  switch (locale.languageCode) {
    case 'en':
      return AppLocalizationsEn();
    case 'zh':
      return AppLocalizationsZh();
  }

  throw FlutterError(
    'AppLocalizations.delegate failed to load unsupported locale "$locale". This is likely '
    'an issue with the localizations generation tool. Please file an issue '
    'on GitHub with a reproducible sample app and the gen-l10n configuration '
    'that was used.',
  );
}
