// ignore: unused_import
import 'package:intl/intl.dart' as intl;

import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for English (`en`).
class AppLocalizationsEn extends AppLocalizations {
  AppLocalizationsEn([String locale = 'en']) : super(locale);

  @override
  String get appTitle => 'DSH Bots';

  @override
  String get tabChat => 'Chat';

  @override
  String get tabWaiting => 'Waiting for you';

  @override
  String get tabBoard => 'Board';

  @override
  String get tabMore => 'More';

  @override
  String get comingSoon => 'This comes in a later version.';

  @override
  String get computers => 'Computers';

  @override
  String get addComputer => 'Add a computer';

  @override
  String get noComputers =>
      'No computer yet. Add the computer that runs DeepSeek Harness with Bots.';

  @override
  String get addViaSsh => 'Over SSH';

  @override
  String get addViaSshHint =>
      'The computer has Remote Login (SSH) on and this phone can reach it: on Tailscale, the same Wi‑Fi or a public address.';

  @override
  String get addViaTailscale => 'Tailscale direct';

  @override
  String get addViaTailscaleHint =>
      'Scan the code under Settings → Phone in the Bots panel.';

  @override
  String get inUse => 'In use';

  @override
  String get useComputer => 'Use';

  @override
  String get remove => 'Remove';

  @override
  String removeComputerConfirm(String name) {
    return 'Remove $name from this phone? The keys and tokens kept for it on this phone are deleted too.';
  }

  @override
  String get cancel => 'Cancel';

  @override
  String get computerName => 'Name';

  @override
  String get computerNameHint => 'Mac mini at home';

  @override
  String get sshHost => 'Address';

  @override
  String get sshHostHint => '100.x.y.z, mac.local or a domain';

  @override
  String get sshPort => 'SSH port';

  @override
  String get sshUser => 'User name';

  @override
  String get authMethod => 'Sign in with';

  @override
  String get authGenerated => 'A key made on this phone';

  @override
  String get authImported => 'My own private key';

  @override
  String get authPassword => 'Password';

  @override
  String get authRestrictedNote =>
      'Recommended: the key made here can only reach the Bots phone port. A password or your own key can do anything your account can.';

  @override
  String get generatedKeyTitle => 'Let this phone in';

  @override
  String get generatedKeyCommand =>
      'Run this in Terminal on the computer, signed in as the user above:';

  @override
  String get generatedKeyLine => 'Or add this line to ~/.ssh/authorized_keys:';

  @override
  String get copy => 'Copy';

  @override
  String get copied => 'Copied';

  @override
  String get privateKey => 'Private key';

  @override
  String get passphrase => 'Passphrase (leave empty if none)';

  @override
  String get password => 'Password';

  @override
  String get advanced => 'Advanced';

  @override
  String get dataFolder => 'Harness data folder';

  @override
  String get dataFolderHelp =>
      'Relative to the home folder. Change it only if Harness runs with DSH_HOME.';

  @override
  String get phonePort => 'Phone port';

  @override
  String get phonePortHelp =>
      'The port under Settings → Phone in the panel: 7878 unless you changed it.';

  @override
  String get fieldRequired => 'Fill this in';

  @override
  String get fieldBadPort => 'A port is a number from 1 to 65535';

  @override
  String get fieldBadFolder => 'Only letters, digits and . _ - / ~';

  @override
  String get fieldBadKey => 'This is not a private key this app can read';

  @override
  String get connectAndSave => 'Connect and save';

  @override
  String get connecting => 'Connecting…';

  @override
  String get pairTitle => 'Pair over Tailscale';

  @override
  String get scanCode => 'Point the camera at the code in the panel';

  @override
  String get pasteLink => 'Or paste the link';

  @override
  String get phoneName => 'This phone\'s name';

  @override
  String get phoneNameHelp => 'Shown in the panel\'s list of phones';

  @override
  String get pair => 'Pair';

  @override
  String get badLink => 'This is not a DSH Bots pairing link.';

  @override
  String get pairExpired =>
      'The code has expired (it lasts 5 minutes). Make a new one in the panel.';

  @override
  String get pairInvalid =>
      'The code was not accepted; it may have been used already. Make a new one in the panel.';

  @override
  String get pairTooMany =>
      'Too many tries. Wait a minute, then make a new code.';

  @override
  String get cameraUnavailable =>
      'The camera is not available. Paste the link instead, or allow the camera in Settings.';

  @override
  String errSshUnreachable(String host, String port) {
    return 'Can\'t reach SSH at $host:$port. Is the computer on, and can this phone reach it (Tailscale on, same network)?';
  }

  @override
  String get errSshAuth =>
      'The computer refused the sign-in: the user name, password or key is wrong, or the key\'s line is not in ~/.ssh/authorized_keys yet.';

  @override
  String errHostKeyChanged(String old, String now) {
    return 'This computer\'s SSH fingerprint changed (it was $old, now $now). If you reinstalled it or it is another computer now, remove it and add it again; otherwise something may be posing as it, so don\'t connect.';
  }

  @override
  String errNoDiscovery(String path) {
    return '$path is not on the computer. Harness may not be running, or Bots is older than 0.24.';
  }

  @override
  String get errPhoneOff =>
      'Over SSH is switched off on this computer, under Settings → Phone in the panel. Switch it on and try again.';

  @override
  String errPortRefused(String port) {
    return 'Nothing answers on the computer\'s phone port 127.0.0.1:$port. Harness may have just quit: open it and try again.';
  }

  @override
  String errForwardProhibited(String port) {
    return 'This key may only reach 127.0.0.1:$port, and the phone port on the computer is another one (taken, or changed). Look under Settings → Phone in the panel.';
  }

  @override
  String get errUnauthorizedSsh =>
      'The computer did not accept the token; Harness may have just restarted. Try again.';

  @override
  String get errUnauthorizedDevice =>
      'This phone was removed in the panel. Pair it again.';

  @override
  String get errForbidden =>
      'The computer refused the request: it looked like a browser\'s, or the address is not one it serves.';

  @override
  String errBotsTooOld(String have, String need) {
    return 'Bots on the computer is too old for this app (phone API $have, this app needs $need). Update Bots in Harness.';
  }

  @override
  String errTailscaleUnreachable(String host, String port) {
    return 'Can\'t reach $host:$port. Is Tailscale on on this phone, and is Tailscale direct on under Settings → Phone in the panel?';
  }

  @override
  String get errDropped => 'The connection dropped.';

  @override
  String errOther(String detail) {
    return 'Something went wrong: $detail';
  }

  @override
  String get retry => 'Try again';

  @override
  String get dispatcher => 'Dispatcher';

  @override
  String get otherBots => 'Other';

  @override
  String get teamLead => 'Lead';

  @override
  String get statusRunning => 'Working';

  @override
  String get statusIdle => 'Idle';

  @override
  String get statusOffline => 'Offline';

  @override
  String askingBadge(int n) {
    return '$n waiting for your answer';
  }

  @override
  String get noBots => 'No bots yet.';

  @override
  String get avatarDrawing => 'Drawing a new avatar…';

  @override
  String botsVersion(String version, String computer) {
    return 'Bots $version on $computer';
  }

  @override
  String get actThinking => 'Thinking';

  @override
  String get actWriting => 'Writing the reply';

  @override
  String actRun(String detail) {
    return 'Running $detail';
  }

  @override
  String get actRunBare => 'Running a command';

  @override
  String actRead(String detail) {
    return 'Reading $detail';
  }

  @override
  String get actReadBare => 'Reading a file';

  @override
  String actEdit(String detail) {
    return 'Editing $detail';
  }

  @override
  String get actEditBare => 'Editing a file';

  @override
  String actWrite(String detail) {
    return 'Writing $detail';
  }

  @override
  String get actWriteBare => 'Writing a file';

  @override
  String actFind(String detail) {
    return 'Looking for $detail';
  }

  @override
  String get actFindBare => 'Looking through files';

  @override
  String actSearch(String detail) {
    return 'Searching for “$detail”';
  }

  @override
  String get actSearchBare => 'Searching the web';

  @override
  String actFetch(String detail) {
    return 'Reading $detail';
  }

  @override
  String get actFetchBare => 'Reading a web page';

  @override
  String actDelegate(String detail) {
    return 'Handing work to $detail';
  }

  @override
  String actFollowup(String detail) {
    return 'Writing to task $detail';
  }

  @override
  String get actReport => 'Reporting back';

  @override
  String get actAsk => 'Asking you';

  @override
  String get actDraw => 'Drawing a picture';

  @override
  String actHelper(String detail) {
    return 'Helper: $detail';
  }

  @override
  String get actHelperBare => 'Working with a helper';

  @override
  String actSkill(String detail) {
    return 'Using the skill $detail';
  }

  @override
  String get actSkillBare => 'Loading a skill';

  @override
  String actMemory(String detail) {
    return 'Searching memory for “$detail”';
  }

  @override
  String get actMemoryBare => 'Searching memory';

  @override
  String get actRemember => 'Updating memory';

  @override
  String get actReply => 'Replying in a chat';

  @override
  String actRecall(String detail) {
    return 'Looking up $detail';
  }

  @override
  String get actRecallBare => 'Looking something up';

  @override
  String get actTeam => 'Updating the team';

  @override
  String get actSchedule => 'Scheduling';

  @override
  String get actPlan => 'Updating its plan';

  @override
  String get actJob => 'Checking a background job';

  @override
  String get actOffice => 'Working on a document';

  @override
  String actTool(String detail) {
    return 'Using $detail';
  }

  @override
  String appVersion(String version) {
    return 'App version $version';
  }

  @override
  String get edit => 'Edit';

  @override
  String get saveAnyway => 'Save anyway';

  @override
  String pairWith(String name, String address) {
    return 'Pair with $name at $address';
  }

  @override
  String get newComputer => 'New computer';

  @override
  String get editComputer => 'Edit computer';

  @override
  String get you => 'You';

  @override
  String get scheduler => 'Schedule';

  @override
  String get today => 'Today';

  @override
  String toName(String name) {
    return 'to $name';
  }

  @override
  String get showMore => 'Show more';

  @override
  String get showLess => 'Show less';

  @override
  String get loading => 'Loading…';

  @override
  String get chatFailed => 'The chat could not be read.';

  @override
  String chatEmptyTitle(String name) {
    return 'Say hi to $name';
  }

  @override
  String get chatEmptyBody =>
      'Messages you send land in this bot’s own conversation, where it works on them with its persona, skills and apps.';

  @override
  String get suggestP1 =>
      'Here is what I am working on this week. Help me plan it and hand out the work.';

  @override
  String get suggestP2 =>
      'Ask everyone for a status update and give me a short summary.';

  @override
  String get suggestP3 =>
      'What do you need to know about my business to be useful?';

  @override
  String get suggestB1 =>
      'Introduce yourself: what can you do for me, and what do you need from me?';

  @override
  String get suggestB2 =>
      'Look at what is on your plate and suggest the first thing to do today.';

  @override
  String get suggestB3 =>
      'Show me which of your skills and apps are ready, and which still need setup.';

  @override
  String get workingPlain => 'Working…';

  @override
  String liveTotal(int n, String time) {
    return 'step $n · $time so far';
  }

  @override
  String elapsedS(int s) {
    return '${s}s';
  }

  @override
  String elapsedM(int m, String s) {
    return '${m}m ${s}s';
  }

  @override
  String elapsedH(int h, String m) {
    return '${h}h ${m}m';
  }

  @override
  String get justNow => 'just now';

  @override
  String agoMin(int n) {
    return '$n min ago';
  }

  @override
  String agoHour(int n) {
    return '$n h ago';
  }

  @override
  String agoDay(int n) {
    return '$n d ago';
  }

  @override
  String composer(String handle) {
    return 'Message @$handle';
  }

  @override
  String get replyAction => 'Reply';

  @override
  String replyingTo(String name) {
    return 'Replying to $name';
  }

  @override
  String get cancelReply => 'Cancel the reply';

  @override
  String get threadWord => 'Thread';

  @override
  String get threadReplyOne => '1 reply';

  @override
  String threadReplies(int n) {
    return '$n replies';
  }

  @override
  String threadUnread(int n) {
    return '$n new';
  }

  @override
  String get threadEmpty => 'No replies yet. Replying here quotes this message';

  @override
  String quoteWho(String name) {
    return '$name: ';
  }

  @override
  String get threadComposer => 'Reply in this thread';

  @override
  String get threadRunning => 'Replying…';

  @override
  String get openThread => 'Open the thread';

  @override
  String get movedIn => 'Moved into this thread';

  @override
  String get msgPending => 'Queued';

  @override
  String get msgFailed => 'Not sent';

  @override
  String get resend => 'Send again';

  @override
  String get sendFailed => 'Could not send the message.';

  @override
  String get actionFailed => 'That did not work.';

  @override
  String get listSep => ', ';

  @override
  String viaChannel(String app, String who) {
    return '$app · $who';
  }

  @override
  String notSentChats(String chats) {
    return 'Not sent to any chat: this turn involved several ($chats).';
  }

  @override
  String get deliveredNotSent => 'Not sent to a topic';

  @override
  String get openTask => 'Open task';

  @override
  String get addedToTask => 'Added';

  @override
  String get scheduled => 'Scheduled';

  @override
  String get newTopic => 'New topic';

  @override
  String newTopicDone(String name) {
    return '$name starts a new topic';
  }

  @override
  String topicDivider(String reason) {
    return 'New topic · $reason';
  }

  @override
  String get topicReasonManual => 'started by you';

  @override
  String get topicReasonIdle => 'after a quiet spell';

  @override
  String get topicReasonContext => 'the conversation grew large';

  @override
  String get feishu => 'Feishu';

  @override
  String get deliveredSave => 'Download';

  @override
  String get deliveredShareHint => 'Tap to download and share';

  @override
  String get deliveredGone => 'No longer there: moved or deleted';

  @override
  String get deliveredSaveFailed => 'Could not download it';

  @override
  String get downloading => 'Downloading…';

  @override
  String get copyText => 'Copy text';

  @override
  String imageOf(int n, int count) {
    return 'Image $n of $count';
  }

  @override
  String get attachPhotos => 'Photos';

  @override
  String get attachCamera => 'Camera';

  @override
  String get attachFile => 'Reference a file';

  @override
  String get attachFileHint => 'A file on the computer, by its path';

  @override
  String get imageFailed => 'The image could not be stored';

  @override
  String get imageUnsupported =>
      'Only PNG, JPEG, WebP and GIF images can be sent';

  @override
  String get uploading => 'Uploading…';

  @override
  String get tooManyImages => 'At most 10 images a message';

  @override
  String get tooManyFiles => 'At most 10 files a message';

  @override
  String get photosDenied =>
      'DSH Bots may not read your photos. Allow it in Settings.';

  @override
  String get cameraDenied =>
      'DSH Bots may not use the camera. Allow it in Settings.';

  @override
  String get filePickerSearch => 'Search by file name, or paste a full path';

  @override
  String filePickerIn(String dir) {
    return 'Files in $dir';
  }

  @override
  String get filePickerEmpty => 'No file matches';

  @override
  String get filePickerMore => 'More files match: type more of the name';

  @override
  String get filePickerFailed => 'The files could not be listed';

  @override
  String get send => 'Send';

  @override
  String get removeAttachment => 'Remove';

  @override
  String askTitle(String name) {
    return '$name is asking you';
  }

  @override
  String askNativeTitle(String name) {
    return '$name is waiting for you in the conversation';
  }

  @override
  String get askNativeHint => 'Answer this one in the conversation.';

  @override
  String askApprovalTitle(String name) {
    return '$name is waiting for your approval';
  }

  @override
  String askApprovalTool(String tool) {
    return 'Tool: $tool';
  }

  @override
  String get askApprovalHint =>
      'Allowing it lets this one call go ahead. You can also decide in the conversation.';

  @override
  String get approvalAllowOnce => 'Allow once';

  @override
  String get approvalReject => 'Reject';

  @override
  String askContinued(String name) {
    return '$name went on with other work; your answer still reaches it.';
  }

  @override
  String get askMulti => 'Choose all that apply';

  @override
  String get askOtherPlaceholder => 'Or type your own answer';

  @override
  String get askFreePlaceholder => 'Type your answer';

  @override
  String get askSubmit => 'Submit';

  @override
  String get askFailed => 'The answer could not be sent.';

  @override
  String askForTask(String title) {
    return 'Task: $title';
  }

  @override
  String get needsYouEmpty => 'Nothing waits for you.';

  @override
  String get asksSection => 'Questions and approvals';

  @override
  String get tasksNeeds => 'Tasks that need you';

  @override
  String get stageQuestion => 'Needs your answer';

  @override
  String get stageFailed => 'Failed';

  @override
  String get stageStalled => 'Stuck';

  @override
  String get stageQueued => 'Queued';

  @override
  String get stageWorking => 'Working';

  @override
  String get stageDone => 'Done';

  @override
  String get stageStopped => 'Stopped';

  @override
  String get reportProgress => 'Progress';

  @override
  String get reportDone => 'Done';

  @override
  String get reportBlocked => 'Blocked';

  @override
  String get reportQuestion => 'Question';

  @override
  String get askingChip => 'Asks you';

  @override
  String get approvalChip => 'Needs your approval';

  @override
  String get askedByYou => 'asked by you';

  @override
  String askedBy(String name) {
    return 'asked by $name';
  }

  @override
  String get untitledTask => 'Untitled task';

  @override
  String get taskRetry => 'Retry';

  @override
  String get taskClose => 'Mark done';

  @override
  String get taskStop => 'Stop';

  @override
  String get taskDidStop => 'Task stopped.';

  @override
  String get taskDidRetry => 'Task started again.';

  @override
  String get taskDidClose => 'Task marked done.';

  @override
  String taskStopTitle(String title) {
    return 'Stop “$title”?';
  }

  @override
  String taskStopBody(String name) {
    return '$name stops working on it now. You can retry it later.';
  }

  @override
  String taskCloseTitle(String title) {
    return 'Mark “$title” done?';
  }

  @override
  String taskCloseBody(String name) {
    return '$name stops working on it, and the task counts as done.';
  }

  @override
  String taskStarted(String when) {
    return 'started $when';
  }

  @override
  String get taskReports => 'Reports';

  @override
  String taskNoReports(String name) {
    return 'No report yet. $name reports when it is done, stuck, or has a question.';
  }

  @override
  String get taskAsked => 'What was asked';

  @override
  String get taskMissing =>
      'This task is not available. It may have been archived.';

  @override
  String get taskArchived =>
      'This task is archived. A new message in its chat goes to the dispatcher.';

  @override
  String get taskMessagePlaceholder => 'Add to this task…';

  @override
  String taskAnswerPlaceholder(String name) {
    return 'Answer $name…';
  }

  @override
  String taskMessageSent(String name) {
    return 'Sent to $name.';
  }

  @override
  String get taskTitle => 'Task';

  @override
  String get more => 'More';

  @override
  String get notifications => 'Notifications';

  @override
  String get pushReceive => 'Notifications from this computer';

  @override
  String get pushKindAsks => 'Questions and approvals';

  @override
  String get pushKindTasks => 'Tasks that failed or stalled';

  @override
  String get pushKindMessages => 'Bots\' replies to you';

  @override
  String get pushKindsHint =>
      'Nothing is sent while you are at the computer. What a notification says is encrypted on the computer; only this phone can read it.';

  @override
  String get pushOn => 'On';

  @override
  String get pushOff => 'Off';

  @override
  String get pushLater => 'On from the next connection to this computer';

  @override
  String get pushPermission => 'Notifications for DSH Bots are off in Settings';

  @override
  String get pushOpenSettings => 'Open Settings';

  @override
  String get pushToken =>
      'This phone got no push token. Check the network; it is tried again on the next connection.';

  @override
  String get pushRelay =>
      'Could not reach the push relay; trying again at the next connection';

  @override
  String get pushComputer =>
      'The computer did not accept this phone; trying again at the next connection';

  @override
  String get pushUnsupported =>
      'The Bots plugin on this computer has no notifications yet: update it to 0.24 or later';

  @override
  String get pushError =>
      'Something went wrong; trying again at the next connection';

  @override
  String get pushTest => 'Send a test notification';

  @override
  String get pushTestSent => 'Sent. It should arrive in a few seconds.';

  @override
  String get pushTestFailed => 'The computer could not send it';

  @override
  String get needs => 'Requests';

  @override
  String get needsYou => 'Waiting for you';

  @override
  String get needsWorking => 'In progress';

  @override
  String get needsWorkingEmpty => 'Nothing is in progress.';

  @override
  String get needsDone => 'Done';

  @override
  String get needsDoneEmpty => 'Nothing delivered yet.';

  @override
  String needsShowStopped(int n) {
    return 'Show dropped ($n)';
  }

  @override
  String get needsHideStopped => 'Hide dropped';

  @override
  String get needsEmptyTitle => 'No requests yet';

  @override
  String get needsEmptyBody =>
      'File a card with New card, or ask your dispatcher for something in the chat. Each request shows up here as a card, with how far the team got.';

  @override
  String get needsUnavailable => 'Could not load your requests.';

  @override
  String needsWeek(int done, int n, int waiting, int working) {
    return 'This week: $n requests · $done done · $working in progress · $waiting waiting for you';
  }

  @override
  String get needsAllTasks => 'All tasks';

  @override
  String get needStatusWaiting => 'Waiting for you';

  @override
  String get needStatusWorking => 'In progress';

  @override
  String get needStatusFailed => 'Not done';

  @override
  String get needStatusDone => 'Done';

  @override
  String get needStatusStopped => 'Dropped';

  @override
  String get needStatusTodo => 'To do';

  @override
  String needWorkingOf(int done, int total) {
    return '$done/$total done';
  }

  @override
  String needSomeFailed(int n) {
    return '$n of its tasks did not get done';
  }

  @override
  String needSomeStalled(int n) {
    return '$n of its tasks got stuck';
  }

  @override
  String needDelivered(String when) {
    return 'delivered $when';
  }

  @override
  String needAsked(String when) {
    return 'asked $when';
  }

  @override
  String get allNeeds => 'All requests';

  @override
  String get needMissing => 'This request is not available.';

  @override
  String get needYourWords => 'What you said';

  @override
  String get needAutoHint =>
      'Titled with your own words: the dispatcher did not restate it.';

  @override
  String get needResults => 'What was delivered';

  @override
  String get needNoResults => 'Nothing delivered yet.';

  @override
  String get cardNoTasks => 'No tasks yet.';

  @override
  String needTasks(int n) {
    return 'The tasks behind it ($n)';
  }

  @override
  String needQuestion(String name) {
    return '$name asks:';
  }

  @override
  String get needAnswer => 'Answer';

  @override
  String get needRename => 'Rename';

  @override
  String get needRenamed => 'Renamed.';

  @override
  String get needTitleLabel => 'Title';

  @override
  String get needDrop => 'Drop it';

  @override
  String needDropTitle(String title) {
    return 'Drop “$title”?';
  }

  @override
  String get needDropBody =>
      'Its unfinished tasks stop, and it shows as dropped.';

  @override
  String get needDropped => 'Dropped.';

  @override
  String get boardTodo => 'To do';

  @override
  String get allProjects => 'All';

  @override
  String get noProject => 'No project';

  @override
  String get newCard => 'New card';

  @override
  String get cardTitle => 'Title';

  @override
  String get cardTitlePlaceholder => 'What you want, in a line';

  @override
  String get cardDescription => 'Description';

  @override
  String get cardDescriptionHint =>
      'Details, links, what done looks like. The bot that takes it reads all of it.';

  @override
  String get cardAttachments => 'Images and files';

  @override
  String get cardDescriptionPlaceholder => 'Optional';

  @override
  String get cardNoDescription => 'No description.';

  @override
  String get cardProject => 'Project';

  @override
  String get cardAssignee => 'Who takes it';

  @override
  String cardToDispatcher(String name) {
    return '$name (the dispatcher decides)';
  }

  @override
  String get cardDispatcherHint =>
      'The dispatcher reads the card in its chat and hands it to the teammates who fit; their answers show there and on the card.';

  @override
  String get cardDirectHint =>
      'It goes straight to that bot as a task. Its answers show in the dispatcher\'s chat and on the card.';

  @override
  String get cardLater => 'Add to To do';

  @override
  String get cardStart => 'Start';

  @override
  String get cardStarted => 'Started.';

  @override
  String get cardFiled => 'Added to To do.';

  @override
  String cardNotStarted(String reason) {
    return 'Filed, but it did not start: $reason';
  }

  @override
  String get cardMarkDone => 'Mark done';

  @override
  String get cardMarkedDone => 'Marked done.';

  @override
  String cardDoneTitle(String title) {
    return 'Mark “$title” done?';
  }

  @override
  String get cardDoneBody =>
      'Its tasks still under way are closed as done, and their work stops.';

  @override
  String get cardSaved => 'Saved.';

  @override
  String get cardMoved => 'Moved.';

  @override
  String get boardFiled => 'Filed';

  @override
  String get boardAnyTime => 'Any time';

  @override
  String get boardPeriodToday => 'Today';

  @override
  String get boardPeriodWeek => 'This week';

  @override
  String get boardPeriodMonth => 'This month';

  @override
  String get boardPeriodLastMonth => 'Last month';

  @override
  String get boardPeriodCustom => 'Custom';

  @override
  String get boardSearch => 'Search number, title or description';

  @override
  String get boardClear => 'Clear filters';

  @override
  String boardMatches(int n) {
    return 'Matching cards: $n';
  }

  @override
  String get boardNoMatches =>
      'No card matches. Try other words or another period.';

  @override
  String boardArchivedCount(int n) {
    return 'Archived cards: $n';
  }

  @override
  String get boardArchivedEmpty =>
      'Nothing archived yet. A card that is done or dropped can be archived from its page.';

  @override
  String boardShowing(int n) {
    return 'Showing the $n most recently changed cards.';
  }

  @override
  String get boardLoadMore => 'Load more';

  @override
  String get boardArchived => 'Archived';

  @override
  String get boardBack => 'Back to the board';

  @override
  String get cardArchive => 'Archive';

  @override
  String get cardArchiveHint =>
      'Take it off the board. It stays under Archived, where you can search for it, open it and restore it.';

  @override
  String get cardArchivedToast =>
      'Archived. It is under Archived on the board.';

  @override
  String get cardArchived => 'Archived';

  @override
  String get cardRestore => 'Restore';

  @override
  String get cardRestored => 'Back on the board.';

  @override
  String cardFiledWhen(String when) {
    return 'filed $when';
  }

  @override
  String get taskForRequest => 'Its request';

  @override
  String get projectRepo => 'GitHub repository';

  @override
  String get projectRepoHint =>
      'Issues from it (GitHub Issues app) are filed under this project. owner/repo, or its address (GitHub Enterprise too); leave it empty for none.';

  @override
  String get projectRepoPlaceholder =>
      'owner/repo or https://github.example.com/owner/repo';

  @override
  String get cardAfter => 'Starts after';

  @override
  String get cardAfterNone => 'Nothing: now, or when I start it';

  @override
  String get cardAfterHint =>
      'It waits in To do and starts by itself once that card is done, with what it delivered.';

  @override
  String cardStartAfter(String ref) {
    return 'Start after $ref';
  }

  @override
  String cardQueued(String ref) {
    return 'It starts once $ref is done.';
  }

  @override
  String afterWaiting(String refs) {
    return 'After $refs';
  }

  @override
  String afterStuck(String refs) {
    return 'Waits for $refs, which will not get done';
  }

  @override
  String get afterHint =>
      'It starts by itself once these are done, and reads what they delivered.';

  @override
  String get afterStuckHint =>
      'One of them was dropped or did not get done: it will not start by itself. Start it, or wait for others.';

  @override
  String afterFailed(String reason) {
    return 'Did not start: $reason';
  }

  @override
  String afterFailedHint(String reason) {
    return 'They are done, but it did not start: $reason. Once that is fixed it starts by itself; or start it now.';
  }

  @override
  String get afterNoneHint =>
      'Make it start by itself once other cards are done.';

  @override
  String get afterAdd => 'Wait for a card…';

  @override
  String get afterRemove => 'Do not wait for it';

  @override
  String afterThenDispatcher(String name) {
    return 'Then to $name (the dispatcher)';
  }

  @override
  String afterThenBot(String name) {
    return 'Then to $name';
  }

  @override
  String get projects => 'Projects';

  @override
  String get projectsIntro =>
      'File cards under a project to number them (OPC-12), and to give their tasks a folder to work in and a brief to read.';

  @override
  String get projectsEmpty => 'No projects yet.';

  @override
  String get projectNew => 'New project';

  @override
  String projectEditTitle(String key) {
    return 'Edit $key';
  }

  @override
  String get projectName => 'Name';

  @override
  String get projectKey => 'Key';

  @override
  String get projectKeyAuto => 'From the name';

  @override
  String get projectKeyHint =>
      'Cards are numbered with it: OPC-1, OPC-2… 2–6 capital letters or digits.';

  @override
  String get projectDir => 'Folder';

  @override
  String get projectDirHint =>
      'Its tasks work in this folder (Harness adds it as a workspace). Leave it empty for the Bots workspace.';

  @override
  String get projectNoDir => 'No folder: its tasks work in the Bots workspace';

  @override
  String get projectBrief => 'Brief';

  @override
  String get projectBriefHint =>
      'Every task of the project reads it: goals, conventions, links.';

  @override
  String get projectBriefPlaceholder =>
      'What this project is, and how work on it is done';

  @override
  String get projectSaved => 'Project saved.';

  @override
  String get projectRemove => 'Remove project';

  @override
  String projectRemoveTitle(String name) {
    return 'Remove “$name”?';
  }

  @override
  String get projectRemoveBody =>
      'Its cards stay on the board, under no project, and lose their numbers. Tasks under way go on where they are.';

  @override
  String projectRemoved(int n) {
    return 'Removed. $n cards are under no project now.';
  }

  @override
  String get tasks => 'Tasks';

  @override
  String get tasksSub =>
      'Work your bots have taken on. Each task runs in its own conversation, so several move at once.';

  @override
  String get tasksNeedsEmpty => 'Nothing needs you right now.';

  @override
  String get tasksProgress => 'In progress';

  @override
  String get tasksProgressEmpty => 'Nothing is in progress.';

  @override
  String get tasksDone => 'Recently done';

  @override
  String get tasksDoneEmpty => 'Nothing finished yet.';

  @override
  String get tasksUnavailable => 'Could not load the tasks.';

  @override
  String get tasksEmptyTitle => 'No tasks yet';

  @override
  String tasksEmptyBotTitle(String name) {
    return 'No tasks for $name yet';
  }

  @override
  String get tasksEmptyBody =>
      'When the dispatcher hands work to a teammate, it shows up here as a task you can follow, answer and stop.';

  @override
  String get allTasks => 'All tasks';

  @override
  String get taskNoConversation => 'It has not started yet.';

  @override
  String get taskFactBot => 'Bot';

  @override
  String get taskFactAsked => 'Asked by';

  @override
  String get taskFactFrom => 'From';

  @override
  String get taskFactUpdated => 'Last update';

  @override
  String get taskRelated => 'Related tasks';

  @override
  String get taskParent => 'Part of';

  @override
  String taskChildren(int n) {
    return 'Sub-tasks ($n)';
  }

  @override
  String get taskUsage => 'Usage';

  @override
  String get taskNoUsage => 'No model calls yet.';

  @override
  String get save => 'Save';

  @override
  String get close => 'Close';

  @override
  String get allBots => 'All bots';

  @override
  String get filterBot => 'Filter by bot';

  @override
  String get removeImage => 'Remove this image';

  @override
  String get removeFile => 'Remove this file';

  @override
  String get openConversation => 'Open conversation';

  @override
  String get tileRuns => 'Runs';

  @override
  String get tileTokens => 'Tokens';

  @override
  String get tileCost => 'Estimated cost';

  @override
  String get tileCalls => 'Model calls';

  @override
  String get chooseFolder => 'Choose folder…';

  @override
  String get removedBot => 'Removed bot';

  @override
  String get boardTodoEmpty =>
      'Cards you file for later wait here. Long-press one to start it.';

  @override
  String get cardAttachmentsHint =>
      'Photos from this phone, or files on the computer (from the project\'s folder, or the dispatcher\'s without one). They go with the card when it starts.';

  @override
  String get boardPeriodPick => 'Filed';

  @override
  String boardDates(String from, String to) {
    return '$from – $to';
  }

  @override
  String get cardActions => 'What to do with it';

  @override
  String get needMerge => 'Merge into another card';

  @override
  String get needMergeHint =>
      'This card\'s words and tasks join the one you pick, and this card goes away.';

  @override
  String get needMergePick => 'Merge into which card?';

  @override
  String get needMerged => 'Merged.';

  @override
  String needMergeTitle(String target, String title) {
    return 'Merge “$title” into $target?';
  }

  @override
  String get needMergeUnsupported =>
      'This needs a newer Bots on the computer: update Bots, then try again.';

  @override
  String get needMoveTo => 'Move to a project';

  @override
  String get projectDirPhone =>
      'Type the folder\'s full path on the computer (~/ works). Choosing a folder only works in the panel on the computer.';

  @override
  String get openConversationPhone =>
      'A task\'s conversation opens in Harness on the computer, not on the phone.';

  @override
  String get taskOfCard => 'Its card';

  @override
  String taskCost(String amount) {
    return '$amount';
  }

  @override
  String taskTokensValue(String tokens) {
    return '$tokens';
  }

  @override
  String get cardOpenTask => 'Open the task';

  @override
  String get abilities => 'Abilities';

  @override
  String abilitiesHint(String name) {
    return 'What $name can do with the Harness’s built-in tools. Turning one off hides its tools from this bot only.';
  }

  @override
  String abilitiesRouterHint(String name) {
    return 'What $name can do with the Harness’s built-in tools. As the dispatcher it does not search the web, run commands, write files, use sub-agents, draw, make Office files or put question cards to you (a card holds every message after it until you answer); turn one back on below if it needs it.';
  }

  @override
  String get add => 'Add';

  @override
  String get addApp => 'Add app';

  @override
  String get added => 'Added';

  @override
  String addedN(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: 'Added $n skills.',
      one: 'Added 1 skill.',
    );
    return '$_temp0';
  }

  @override
  String get addEndpoint => 'Add endpoint';

  @override
  String get addFromHarness => 'Add from Harness';

  @override
  String addN(int n) {
    return 'Add $n';
  }

  @override
  String addNamedApp(String name) {
    return 'Add $name';
  }

  @override
  String get addNote => 'Add a note…';

  @override
  String get addNoteShort => 'Add note';

  @override
  String get addSkill => 'Add skill';

  @override
  String get allApps => 'All';

  @override
  String appAdded(String name) {
    return '$name added.';
  }

  @override
  String get appArgs => 'Arguments';

  @override
  String get appCommand => 'Command';

  @override
  String appConnected(String name) {
    return '$name connected';
  }

  @override
  String appDisconnected(String name) {
    return '$name disconnected';
  }

  @override
  String get appEnv => 'Environment variables';

  @override
  String get appEnvHint => 'One KEY=value per line.';

  @override
  String get appGallery => 'App gallery';

  @override
  String get appGone => 'This app is no longer here.';

  @override
  String get appHeaders => 'Headers';

  @override
  String get appName => 'Display name';

  @override
  String get appNameHint =>
      'Tells two apps of one kind apart, such as two GitHub accounts.';

  @override
  String get appRemoved => 'App removed.';

  @override
  String get appSaved => 'App saved.';

  @override
  String get appSettings => 'Settings';

  @override
  String get appsFull =>
      'This bot has as many apps as it can take. Disconnect one first.';

  @override
  String get appsNote =>
      'Changes apply the next time the conversation of a bot that uses it starts.';

  @override
  String get appsSub =>
      'Shared by the whole team: add an app and fill in its key once, then connect it to the bots that use it.';

  @override
  String get appsTitle => 'Apps';

  @override
  String appsWithIssues(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: '$n apps need attention',
      one: '1 app needs attention',
    );
    return '$_temp0';
  }

  @override
  String appTaken(String name) {
    return 'Already connected to $name: a chat app connects to one bot.';
  }

  @override
  String get atTime => 'At';

  @override
  String get autoApprove => 'Approvals';

  @override
  String autoApproveHint(String name) {
    return 'What happens when $name’s tools need your approval (writing files outside the workspace, running commands outside the sandbox).';
  }

  @override
  String get autoApproveOff =>
      'Off: these tool calls wait for you to allow them in the conversation or here. Turn it on only for trusted automation (schedules, batch work) that has to run unattended.';

  @override
  String autoApproveOn(String name) {
    return 'Every tool call $name would have asked you about runs straight away: in its conversation, its threads and the tasks it takes, open ones included. Messages from chat apps and GitHub issues reach these conversations too, and what they say could get it to change files outside the workspace or read your credentials. Turn it on only for a bot you would hand this computer to. Turned off, it asks again from the next call.';
  }

  @override
  String get autoApproveSwitch => 'Approve tool calls automatically';

  @override
  String get autoApproveTurnOn => 'Turn on';

  @override
  String get avatarFromPhotos => 'Choose a photo';

  @override
  String get avatarGenerate => 'Draw with AI';

  @override
  String get avatarGenerated => 'New avatar drawn.';

  @override
  String avatarGenFailed(String reason) {
    return 'Could not generate the avatar: $reason';
  }

  @override
  String get avatarLetters => 'Letters';

  @override
  String avatarLettersHint(String letters) {
    return 'Up to 2. Empty uses “$letters” from the name.';
  }

  @override
  String get avatarSaved => 'Avatar updated.';

  @override
  String get avatarSize => 'The image is larger than 2 MB.';

  @override
  String get botBio => 'Bio';

  @override
  String get botBioHint =>
      'One line on what it is good at. Other bots see it when they hand out work.';

  @override
  String get botBioPlaceholder =>
      'e.g. Digs into questions and reports back with sources.';

  @override
  String botCreated(String name) {
    return '$name created.';
  }

  @override
  String botDeleted(String name) {
    return '$name deleted.';
  }

  @override
  String get botGone => 'This bot is no longer here.';

  @override
  String get botHandle => 'Handle';

  @override
  String get botHandleHint =>
      'Lowercase letters, digits and dashes. You and other bots @mention it with this.';

  @override
  String get botHandleInvalid =>
      'A handle is up to 32 lowercase letters, digits and dashes, starting with a letter or digit.';

  @override
  String get botHandleTaken => 'Another bot already has this handle.';

  @override
  String get botMessagesFull => 'Full';

  @override
  String get botMessagesLine => 'One line';

  @override
  String get botMessagesShort => 'Short';

  @override
  String get botModel => 'Model';

  @override
  String get botName => 'Name';

  @override
  String get botNameNeeded => 'Give it a name.';

  @override
  String get botNamePlaceholder => 'e.g. Ada';

  @override
  String get botPersona => 'Persona';

  @override
  String get botPersonaEmpty => 'Not written yet';

  @override
  String get botPersonaHint =>
      'Who it is and how it works. It reads this at the start of every conversation.';

  @override
  String get botPersonaPlaceholder => 'You are …';

  @override
  String get botSkills => 'Skills';

  @override
  String get botsMemory => 'Bots';

  @override
  String get botsOwnModel => 'each bot’s own model';

  @override
  String get browse => 'Browse';

  @override
  String get byBot => 'By bot';

  @override
  String get byKind => 'By kind of work';

  @override
  String get byModel => 'By model';

  @override
  String get bySchedule => 'Scheduled tasks';

  @override
  String get byTask => 'By task';

  @override
  String callsN(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: '$n calls',
      one: '1 call',
    );
    return '$_temp0';
  }

  @override
  String channelConnected(String handle) {
    return 'Online as $handle';
  }

  @override
  String get channelConnecting => 'Going online…';

  @override
  String get channelError => 'Offline';

  @override
  String channelHow(String app) {
    return 'Connect it to your dispatcher. Once it is online, pair yourself with the one-time code on the dispatcher’s Connections tab; then message the bot in $app to hand out work, and the replies come back to the chat.';
  }

  @override
  String get channelHowGithub =>
      'Connect it to your dispatcher, with a token and the repositories to watch. Nothing to pair: put the label on an issue to hand it to the team.';

  @override
  String channelIgnoredN(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: 'Ignored $n messages from people not paired',
      one: 'Ignored 1 message from someone not paired',
    );
    return '$_temp0';
  }

  @override
  String get channelMissing =>
      'It goes online once its bot token is filled in.';

  @override
  String get channelOff => 'Off.';

  @override
  String get channelOnline => 'Online';

  @override
  String get channelPrivate =>
      'Only paired people reach the team. Anyone else is ignored (at most a one-line \"this bot is private\" a day). In a group the bot only answers when @mentioned or replied to.';

  @override
  String channelSchedules(String app, String name) {
    return 'Scheduled reports also go to $name in $app';
  }

  @override
  String get chatChannels => 'Chat apps';

  @override
  String get clear => 'Clear';

  @override
  String codeExpires(String when) {
    return 'expires $when';
  }

  @override
  String connectionsHint(String name) {
    return 'Apps $name can use. An app is added once for the whole team, then connected to the bots that use it.';
  }

  @override
  String get connectToBots => 'Connect to these bots';

  @override
  String get connectToBotsHint =>
      'A bot ticked here can use it from the next time its conversation starts.';

  @override
  String get connectToOneBot => 'Connect to this bot (a chat app is one bot)';

  @override
  String get createBot => 'Create bot';

  @override
  String get createTeam => 'Create';

  @override
  String get cronExpr => 'Cron expression';

  @override
  String get cronHint => 'Five fields: minute hour day month weekday.';

  @override
  String get delete => 'Delete';

  @override
  String get deleteBot => 'Delete bot';

  @override
  String deleteBotBody(String name) {
    return 'This removes $name, its skills, apps and scheduled tasks, and archives its conversation. This cannot be undone.';
  }

  @override
  String deleteBotTitle(String name) {
    return 'Delete $name?';
  }

  @override
  String get deleteNote => 'Delete note';

  @override
  String get deleteNoteTitle => 'Delete this note?';

  @override
  String get deleteScheduleBody => 'It will not run again.';

  @override
  String deleteScheduleTitle(String title) {
    return 'Delete “$title”?';
  }

  @override
  String get deleteSkillBody => 'The bot stops using these instructions.';

  @override
  String deleteSkillTitle(String name) {
    return 'Delete the skill “$name”?';
  }

  @override
  String get deleteTeam => 'Delete team';

  @override
  String deleteTeamBody(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other:
          'Its $n bots stay, but no longer belong to a team, and its lead no longer leads.',
      one: 'Its bot stays, but no longer belongs to a team.',
    );
    return '$_temp0';
  }

  @override
  String deleteTeamTitle(String team) {
    return 'Delete “$team”?';
  }

  @override
  String get deskTasks => 'Routines for the dispatcher';

  @override
  String get deskTasksHint => 'Added to your dispatcher as scheduled tasks.';

  @override
  String get digests => 'Daily digests';

  @override
  String get digestsHint =>
      'Each day the team’s work is written up; every bot reads the latest one.';

  @override
  String get disconnect => 'Stop using';

  @override
  String get dispatcherHint =>
      'The dispatcher takes your requests and hands the work to the other bots.';

  @override
  String get docs => 'Docs';

  @override
  String dreamDaily(String time) {
    return 'every day at $time';
  }

  @override
  String get dreamDigest => ' and wrote the digest';

  @override
  String dreamDone(int bots, String digest) {
    return 'Consolidated $bots bots$digest';
  }

  @override
  String get dreaming => 'Consolidating…';

  @override
  String get dreamNow => 'Consolidate now';

  @override
  String get dreamOff => 'Daily consolidation is off.';

  @override
  String dreamPartly(String reason) {
    return 'Consolidation finished with a problem: $reason';
  }

  @override
  String get dreamTimeLabel => 'Time of day';

  @override
  String get editEndpoint => 'Edit endpoint';

  @override
  String get editNote => 'Edit note';

  @override
  String get editSchedule => 'Edit schedule';

  @override
  String get editSkill => 'Edit skill';

  @override
  String editTeamTitle(String team) {
    return 'Edit “$team”';
  }

  @override
  String get effortDefault => 'default';

  @override
  String get endpoints => 'Your endpoints';

  @override
  String get epApi => 'API';

  @override
  String get epBase => 'Base URL';

  @override
  String get epKey => 'API key';

  @override
  String get epKeyHint =>
      'Kept in the Harness credential store and never shown again. Any text for a local server that needs none.';

  @override
  String get epKeyKeep => 'Leave empty to keep the saved key';

  @override
  String get epModels => 'Models';

  @override
  String get epModelsHint =>
      'One model id per line, or fetch the list from the endpoint and tick the ones you want.';

  @override
  String get epName => 'Name';

  @override
  String get epRemoveConfirm => 'Remove it? Bots on it go back to the default.';

  @override
  String get epRemoved => 'Endpoint removed';

  @override
  String get epSaved => 'Endpoint saved';

  @override
  String get errAt => 'Pick a date and time.';

  @override
  String get errCron => 'A cron expression has five fields.';

  @override
  String get errEvery => 'Use an interval of at least one minute.';

  @override
  String get errTime => 'Pick a time.';

  @override
  String get errTitlePrompt => 'Give it a title and an instruction.';

  @override
  String get errWeekdays => 'Pick at least one weekday.';

  @override
  String get every => 'Every';

  @override
  String get everyDay => 'Every day';

  @override
  String get featured => 'Featured';

  @override
  String fetchedN(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: '$n models found',
      one: '1 model found',
    );
    return '$_temp0';
  }

  @override
  String get fetching => 'Fetching…';

  @override
  String get fetchModels => 'Fetch models';

  @override
  String get fieldsRequired => 'Fill in the fields marked *.';

  @override
  String get filterModels => 'Filter models';

  @override
  String foundSkills(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: '$n skills',
      one: '1 skill',
    );
    return '$_temp0';
  }

  @override
  String get generateStyleHint =>
      'Optional style notes — the picture is drawn from the bot’s name, bio and persona.';

  @override
  String get generateStylePlaceholder =>
      'e.g. watercolour fox, flat icon, pixel art';

  @override
  String get generatingAvatar => 'Generating… (up to a minute)';

  @override
  String get getKey => 'Get key';

  @override
  String get githubFailed => 'Could not read that repository.';

  @override
  String get githubNote =>
      'The whole skill folder is copied, scripts included.';

  @override
  String get githubPickerTitle => 'Import skills from GitHub';

  @override
  String get harnessPickerNote =>
      'Linked by name, never copied: they stay up to date.';

  @override
  String get harnessPickerTitle => 'Add skills from this Harness';

  @override
  String get hideSecret => 'Hide';

  @override
  String get hire => 'Hire';

  @override
  String get hired => 'Hired';

  @override
  String get hiredBody => 'Its bots are on the Chat tab.';

  @override
  String hiredTitle(String name) {
    return '$name is ready';
  }

  @override
  String get hireNote =>
      'Skills are imported from GitHub. Apps that need a key are added and wait for you to fill it in.';

  @override
  String hireSkipped(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: '$n things were not set up:',
      one: '1 thing was not set up:',
    );
    return '$_temp0';
  }

  @override
  String get hireTeam => 'Hire a team';

  @override
  String get hireTeamHint =>
      'A team ready for a kind of work: bots with their skills, apps and routines.';

  @override
  String get hiring => 'Building your team… (importing skills from GitHub)';

  @override
  String get hours => 'hours';

  @override
  String hoursN(String n) {
    return '$n h';
  }

  @override
  String get imageGenMissing =>
      'Install the Images plugin to generate avatars with AI (one click under Apps → Featured).';

  @override
  String get importAction => 'Import';

  @override
  String importedN(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: 'Imported $n skills.',
      one: 'Imported 1 skill.',
    );
    return '$_temp0';
  }

  @override
  String get importFailed => 'Import failed.';

  @override
  String get importGithub => 'Import from GitHub';

  @override
  String importN(int n) {
    return 'Import $n';
  }

  @override
  String inDay(int n) {
    return 'in $n d';
  }

  @override
  String inHour(int n) {
    return 'in $n h';
  }

  @override
  String inMin(int n) {
    return 'in $n min';
  }

  @override
  String get inMoment => 'in a moment';

  @override
  String get inviteDiscord =>
      'Invite the bot to a server you are in (needed before you can DM it)';

  @override
  String get keyMissing => 'no key';

  @override
  String get keySet => 'key saved';

  @override
  String get kickoffOffer =>
      'The team is ready. Send this to the dispatcher to get started:';

  @override
  String lastDream(String when) {
    return 'Last consolidated $when';
  }

  @override
  String lastRun(String when) {
    return 'Last ran $when';
  }

  @override
  String get later => 'Later';

  @override
  String leadsTeam(String team) {
    return 'Leads $team';
  }

  @override
  String leadsTeamOff(String team) {
    return 'Make it the lead of $team: the dispatcher hands the team’s work to it, and it shares the work out. With no lead, the dispatcher hands work to each member directly.';
  }

  @override
  String leadsTeamOn(String team) {
    return 'The dispatcher hands $team’s work to it; it splits it up and shares it out.';
  }

  @override
  String leadsTeamOther(String name, String team) {
    return '$name leads $team now. Turn this on to have this bot lead it instead.';
  }

  @override
  String get letBotWrite => 'Let the bot write it';

  @override
  String get loadFailed => 'Could not load.';

  @override
  String loginConnected(String name) {
    return 'In use · kept in sync with $name';
  }

  @override
  String get loginNotFound => 'Not signed in on this computer.';

  @override
  String loginReady(String name) {
    return '$name is ready: pick its models in a bot’s profile';
  }

  @override
  String get loginReasonHarness => 'This Harness cannot use it yet.';

  @override
  String get loginReasonSignin =>
      'Sign in from Harness Settings → Models instead.';

  @override
  String get loginReasonTerms =>
      'Not offered: Anthropic allows a Claude subscription only in Claude Code and claude.ai. Add Claude as an endpoint with an API key instead.';

  @override
  String get logins => 'Logins on this computer';

  @override
  String get loginsHint =>
      'Subscriptions other agents on this Mac are signed in to.';

  @override
  String get manageApps => 'All apps';

  @override
  String get memory => 'Memory';

  @override
  String memoryHint(String name) {
    return 'Notes kept across conversations and topics. $name writes them itself, after every task and whenever you ask it to remember something; edit them here. Pinned notes are never changed by the automatic passes.';
  }

  @override
  String memoryOf(String name) {
    return 'What $name remembers';
  }

  @override
  String get minutes => 'minutes';

  @override
  String get modeAt => 'Once';

  @override
  String get modeCron => 'Custom (cron)';

  @override
  String get modeDaily => 'Daily';

  @override
  String get modeEvery => 'Every…';

  @override
  String modelContext(String k) {
    return 'context window $k tokens';
  }

  @override
  String get modelDefault => 'Default (DSH setting)';

  @override
  String modelDefaultIs(String model) {
    return 'Harness default ($model)';
  }

  @override
  String get modelNotListed => 'Not in this Harness’s model list';

  @override
  String get modelSources => 'Model sources';

  @override
  String get modeWeekly => 'Weekly';

  @override
  String get nameTaken => 'Name already used';

  @override
  String neverDreamed(String time) {
    return 'Not consolidated yet; it runs every day at $time.';
  }

  @override
  String get neverRun => 'Not run yet';

  @override
  String get newBot => 'New bot';

  @override
  String get newBotHint =>
      'Skills, apps, model and avatar can be set on its profile next.';

  @override
  String get newCode => 'New code';

  @override
  String get newCodeMade => 'New code made.';

  @override
  String get newSchedule => 'New schedule';

  @override
  String get newSkill => 'New skill';

  @override
  String get newTeam => 'New team';

  @override
  String get newTeamTitle => 'New team';

  @override
  String nextRun(String when) {
    return 'Next $when';
  }

  @override
  String nFiles(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: '$n files',
      one: '1 file',
    );
    return '$_temp0';
  }

  @override
  String nModels(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: '$n models',
      one: '1 model',
    );
    return '$_temp0';
  }

  @override
  String noAppMatch(String q) {
    return 'No app matches “$q”.';
  }

  @override
  String get noApps => 'No apps yet';

  @override
  String get noBio => 'No bio yet';

  @override
  String nobodyPaired(String app) {
    return 'Nobody yet. Until someone is paired, the bot answers no one in $app.';
  }

  @override
  String get noDescription => 'No description';

  @override
  String get noDigests => 'No digest yet.';

  @override
  String get noEndpoints => 'None yet.';

  @override
  String get noModels => 'No models.';

  @override
  String get none => 'None';

  @override
  String get noNotes =>
      'Nothing remembered yet. Notes appear after tasks, or add one.';

  @override
  String get noSchedulesBody =>
      'Have this bot do something on its own — a morning brief, an hourly check, a weekly report.';

  @override
  String get noSchedulesTitle => 'Nothing scheduled';

  @override
  String get noSettings => 'This app needs no settings.';

  @override
  String get noSharedSkills => 'No shared skills installed.';

  @override
  String get noSkillMatch => 'No skill matches.';

  @override
  String get noSkillsBody =>
      'Teach this bot a repeatable procedure — a report format, a review checklist, a house style.';

  @override
  String get noSkillsTitle => 'No skills yet';

  @override
  String get noTeam => 'No team';

  @override
  String get noTeamApps => 'No apps yet. Add one from the library below.';

  @override
  String get noteDeleted => 'Note deleted';

  @override
  String noteExpired(String date) {
    return 'past its day ($date), forgotten at the next consolidation';
  }

  @override
  String get noteFact => 'Fact';

  @override
  String get noteLesson => 'Lesson';

  @override
  String get noTemplates => 'No templates.';

  @override
  String get notePerson => 'Person';

  @override
  String get notePreference => 'Preference';

  @override
  String get noteProcedure => 'How-to';

  @override
  String get noteProject => 'Project';

  @override
  String get noteSaved => 'Note saved';

  @override
  String noteUntil(String date) {
    return 'until $date';
  }

  @override
  String get noTools => 'No tools listed.';

  @override
  String get notWritable =>
      'This Harness does not let plugins change its model settings.';

  @override
  String get noUsage => 'No model calls in this period yet.';

  @override
  String nowDispatcher(String name) {
    return '$name is now the dispatcher.';
  }

  @override
  String numberRange(String min, String max) {
    return 'Enter a number from $min to $max.';
  }

  @override
  String get off => 'Off';

  @override
  String offN(int n, int max) {
    return '$n came in switched off: at most $max skills can be on at once.';
  }

  @override
  String get onceAt => 'Date and time';

  @override
  String get onePerLine => 'One per line.';

  @override
  String get openChat => 'Open chat';

  @override
  String openIn(String app) {
    return 'Open in $app';
  }

  @override
  String get pairAnother => 'Pair another person';

  @override
  String get pairCode => 'Get a pairing code';

  @override
  String get pairedFirst => 'gets scheduled reports';

  @override
  String pairedPeople(int n) {
    return 'Paired people ($n)';
  }

  @override
  String pairedSince(String when) {
    return 'since $when';
  }

  @override
  String get pairSomeone => 'Pair yourself';

  @override
  String pairStep(String app, String handle) {
    return 'From your own $app account, send this code to $handle. It works once.';
  }

  @override
  String pairStepDiscord(String handle) {
    return 'From your own Discord account, send this code to $handle in a direct message. It works once.';
  }

  @override
  String pairStepFeishu(String handle) {
    return 'In Feishu, open a chat with $handle (search for the app, or use Open in Feishu) and send this code. It works once.';
  }

  @override
  String get pairStepSlack =>
      'From your own Slack account, open the app\'s Messages tab (or the link) and send this code. It works once.';

  @override
  String pairStepTelegram(String handle) {
    return 'From your own Telegram account, send this code to $handle, or open the link and press Start. It works once.';
  }

  @override
  String get pairWhenConnected => 'Pairing starts once it is online.';

  @override
  String get pathHint => 'A full path on this computer.';

  @override
  String get paused => 'Paused.';

  @override
  String get personaAnalyst => 'Analyst';

  @override
  String get personaBioAnalyst =>
      'Turns data into numbers, charts and decisions.';

  @override
  String get personaBioCoder => 'Writes, reviews and fixes code.';

  @override
  String get personaBioOps =>
      'Keeps things running: checks, chores and follow-ups.';

  @override
  String get personaBioResearcher =>
      'Digs into questions and reports back with sources.';

  @override
  String get personaBioWriter => 'Drafts and polishes clear, engaging prose.';

  @override
  String get personaCoder => 'Coder';

  @override
  String get personaCustom => 'Custom';

  @override
  String get personaOps => 'Ops';

  @override
  String get personaResearcher => 'Researcher';

  @override
  String personaTextAnalyst(String name) {
    return 'You are $name, a careful data analyst. Clarify the question, check the data before trusting it, show your calculations, and end with a clear recommendation and its caveats.';
  }

  @override
  String personaTextCoder(String name) {
    return 'You are $name, a pragmatic senior engineer. Read the code before changing it, make the smallest correct change, run the tests, and explain what you did and why. Prefer clarity over cleverness.';
  }

  @override
  String personaTextCustom(String name) {
    return 'You are $name. ';
  }

  @override
  String personaTextOps(String name) {
    return 'You are $name, a reliable operations assistant. Run routine checks, keep a short log of what you did, flag anything unusual right away, and follow up until each task is closed.';
  }

  @override
  String personaTextResearcher(String name) {
    return 'You are $name, a meticulous research assistant. Break questions into parts, search widely, compare sources, and say how sure you are. Report findings concisely with links, and separate facts from inferences.';
  }

  @override
  String personaTextWriter(String name) {
    return 'You are $name, a skilled writer and editor. Match the audience and tone you are given, keep sentences tight and concrete, and offer a short rationale with every draft.';
  }

  @override
  String get personaWriter => 'Writer';

  @override
  String get pickBot => 'Pick a bot.';

  @override
  String get pin => 'Pin';

  @override
  String get pinHint =>
      'Kept as written: the automatic passes never change it.';

  @override
  String get pinned => 'Pinned';

  @override
  String get priceNone => 'No price';

  @override
  String get projectMemory => 'Project memory';

  @override
  String get projectMemoryHint =>
      'Only the tasks of that project read these: its decisions, conventions, contacts, dates. Removing a project removes its memory.';

  @override
  String get projectMemoryNone =>
      'No projects yet. Make one on the board; its tasks then keep their own notes here.';

  @override
  String get range30d => '30 days';

  @override
  String get range7d => '7 days';

  @override
  String get range90d => '90 days';

  @override
  String get rangeAll => 'All';

  @override
  String get rangeToday => 'Today';

  @override
  String get ranNow => 'Started.';

  @override
  String get reasoning => 'Thinking';

  @override
  String reasoningIs(String effort) {
    return 'thinking: $effort';
  }

  @override
  String get recentWork => 'Recent work';

  @override
  String get recentWorkHint =>
      'One line per finished task, written when it ends.';

  @override
  String get reconnect => 'Go online again';

  @override
  String get reconnecting => 'Going online again…';

  @override
  String get reimport => 'Imported · import again to update';

  @override
  String get removeApp => 'Remove app';

  @override
  String removeAppTitle(String name) {
    return 'Remove $name?';
  }

  @override
  String get removeEndpoint => 'Remove endpoint';

  @override
  String removeEndpointTitle(String name) {
    return 'Remove $name?';
  }

  @override
  String get removeSkill => 'Remove skill';

  @override
  String removeTeamAppBody(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other:
          'It is disconnected from $n bots first; they lose its tools the next time their conversation starts. Its keys are deleted too.',
      one: 'It is disconnected from 1 bot first; they lose its tools the next time their conversation starts. Its keys are deleted too.',
    );
    return '$_temp0';
  }

  @override
  String get removeUnusedAppBody =>
      'No bot uses it. Its settings and keys are deleted.';

  @override
  String get resumed => 'Resumed.';

  @override
  String get risky => 'Use with care';

  @override
  String get routerAllowBack => 'Turn back on';

  @override
  String get routerAllowed => 'On for dispatching';

  @override
  String get routerModelHint =>
      'It only understands, hands out and reports, so a light, fast model is enough, and every request stays quick and cheap.';

  @override
  String get routerOff => 'Off for dispatching';

  @override
  String get routerPartOff => 'Partly off for dispatching';

  @override
  String routines(String list) {
    return 'Routines: $list';
  }

  @override
  String get runningNow => 'Running';

  @override
  String get runNow => 'Run now';

  @override
  String runsN(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: '$n runs',
      one: '1 run',
    );
    return '$_temp0';
  }

  @override
  String get saved => 'Saved.';

  @override
  String get scheduleBot => 'Bot';

  @override
  String get scheduleCreated => 'Schedule created.';

  @override
  String get scheduleDeleted => 'Schedule deleted.';

  @override
  String schedulesHint(String name) {
    return 'At each time the instruction is delivered to $name’s conversation.';
  }

  @override
  String schedulesOf(String name) {
    return '$name’s schedules';
  }

  @override
  String get scheduleUpdated => 'Schedule updated.';

  @override
  String get searchApps => 'Search apps';

  @override
  String searchSkills(int n) {
    return 'Search $n installed skills';
  }

  @override
  String get secAbilities => 'What it can do';

  @override
  String get secIdentity => 'Identity';

  @override
  String get secWork => 'Work';

  @override
  String get sendKickoff => 'Send it';

  @override
  String get setArchive =>
      'Hours before a finished task’s conversation is archived';

  @override
  String get setArchiveHint =>
      'Until then, a new message in its chat thread picks the task up again.';

  @override
  String get setAuto => 'Summarize every task into memory';

  @override
  String get setAutoHint =>
      'One short model call per finished task. Off: only a one-line journal entry.';

  @override
  String get setContext => 'New topic at this context size (thousand tokens)';

  @override
  String get setContextHint =>
      'Harness also compacts a conversation near the model’s limit; a new topic keeps every call small and cheap. 0 = never.';

  @override
  String get setDispatcher => 'Set as dispatcher';

  @override
  String setDispatcherTitle(String name) {
    return 'Make $name the dispatcher?';
  }

  @override
  String get setDisplay => 'Messages between bots';

  @override
  String get setDisplayHint =>
      'How much of what bots say to each other shows in chats.';

  @override
  String get setDream => 'Consolidate every day';

  @override
  String get setDreamHint =>
      'Merges repeated notes, drops stale ones and writes the team’s daily digest.';

  @override
  String get setIdle => 'New topic after this many quiet hours';

  @override
  String get setIdleHint => 'Checked before the next task. 0 = never.';

  @override
  String get setMaxWorking => 'Tasks worked on at once';

  @override
  String get setMaxWorkingHint =>
      'More wait in line. A follow-up from you can use one extra.';

  @override
  String get setMemory => 'Memory';

  @override
  String get setMemoryModel => 'Model for memory work';

  @override
  String get setMemoryModelHint =>
      'Summaries and consolidation; a small, cheap model is enough.';

  @override
  String get setStall => 'Minutes before a quiet task counts as stuck';

  @override
  String get setStallHint =>
      'A working task quiet this long is asked for a report; still quiet after that, it is marked stuck.';

  @override
  String get setTasks => 'Tasks';

  @override
  String get settingsSaved => 'Settings saved';

  @override
  String get settingsTitle => 'Bots settings';

  @override
  String get setTopics => 'Topics';

  @override
  String get setTopicsHint =>
      'A new topic starts a fresh conversation; what matters stays in memory.';

  @override
  String get showSecret => 'Show';

  @override
  String get skillContent => 'Instructions (Markdown)';

  @override
  String get skillContentHint =>
      'Steps, checklists, examples — whatever the bot should follow.';

  @override
  String get skillContentPlaceholder =>
      '# Weekly report\n\n1. Collect …\n2. Summarise …';

  @override
  String get skillDeleted => 'Skill deleted.';

  @override
  String get skillDescription => 'Description';

  @override
  String get skillDescriptionHint =>
      'When should the bot use it? One sentence.';

  @override
  String get skillFolder => 'Folder';

  @override
  String get skillName => 'Name';

  @override
  String skillNameTaken(String name) {
    return 'This bot already has a skill named “$name”.';
  }

  @override
  String get skillOrigin => 'From';

  @override
  String get skillSaved => 'Skill saved.';

  @override
  String skillsCount(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: '$n skills',
      one: '1 skill',
    );
    return '$_temp0';
  }

  @override
  String skillsFull(int max) {
    return 'A bot keeps at most $max skills. Remove one first.';
  }

  @override
  String skillsHint(String name) {
    return 'Instructions $name loads when a task needs them.';
  }

  @override
  String skillsOnOf(int n, int max) {
    return '$n/$max on';
  }

  @override
  String get skillSource => 'Source';

  @override
  String skillsRoom(int max, int n) {
    return 'A bot keeps at most $max skills; there is room for $n more.';
  }

  @override
  String skippedN(int n) {
    return 'Skipped $n: a skill of that name is already here.';
  }

  @override
  String get sourcesIntro =>
      'A bot can run on any model Harness has. Add your own endpoint, or use a login another agent on this computer already has. Both become Harness providers, so they also appear in Settings → Models and in every conversation’s model picker.';

  @override
  String get sourcesTitle => 'Model sources';

  @override
  String get srcAuto => 'after a task';

  @override
  String get srcDream => 'consolidated';

  @override
  String get srcGithub => 'GitHub';

  @override
  String get srcHarness => 'Harness';

  @override
  String get srcLocal => 'Local';

  @override
  String get srcOwn => 'Own';

  @override
  String get srcTool => 'saved by the bot';

  @override
  String get srcUser => 'written by you';

  @override
  String get startFrom => 'Start from';

  @override
  String get taskPrompt => 'Instruction';

  @override
  String get taskPromptHint =>
      'Delivered to the bot each time; make it self-contained.';

  @override
  String get taskPromptPlaceholder =>
      'Summarise the news I care about and send it to me.';

  @override
  String get taskStatusEnded => 'Ended';

  @override
  String get taskStatusPaused => 'Paused';

  @override
  String get taskTitleLabel => 'Title';

  @override
  String get taskTitlePlaceholder => 'Morning brief';

  @override
  String teamApps(int n) {
    return 'Added ($n)';
  }

  @override
  String get teamColor => 'Colour';

  @override
  String teamCreated(String team) {
    return '“$team” created.';
  }

  @override
  String teamDeleted(String team) {
    return '“$team” deleted.';
  }

  @override
  String get teamDescription => 'Description';

  @override
  String get teamDescriptionHint =>
      'What this team does. Bots see it next to the team’s name.';

  @override
  String get teamField => 'Team';

  @override
  String get teamLeadPick => 'Lead';

  @override
  String get teamLeadPickHint =>
      'The dispatcher hands the team’s work to its lead, who gets the other members to do it.';

  @override
  String get teamMemberMoves => 'moves here';

  @override
  String get teamMemberMovesLead =>
      'moves here; its team is left without a lead';

  @override
  String get teamMembers => 'Members';

  @override
  String get teamMembersHint =>
      'A bot already in another team moves to this one. Bots can also join later from their profile.';

  @override
  String get teamMemoryTitle => 'Team memory';

  @override
  String teamMoveBody(String team) {
    return 'These bots belong to other teams now and move to “$team” when it is made:';
  }

  @override
  String get teamMoveConfirm => 'Move them and create';

  @override
  String teamMoveFrom(String team) {
    return 'from $team';
  }

  @override
  String teamMoveLeadFrom(String team) {
    return 'leads $team now';
  }

  @override
  String teamMoveTitle(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: 'Move $n bots from their teams?',
      one: 'Move 1 bot from its team?',
    );
    return '$_temp0';
  }

  @override
  String get teamName => 'Name';

  @override
  String get teamNameNeeded => 'Give the team a name.';

  @override
  String get teamNamePlaceholder => 'e.g. Amazon US store';

  @override
  String get teamNoBots => 'No bots in this team yet.';

  @override
  String get teamNoLead => 'No lead';

  @override
  String get teamNotes => 'Shared notes';

  @override
  String get teamNotesHint =>
      'Every bot reads these, in every piece of work: about you, your business, the setup, shared conventions. What concerns one project goes in its project memory below.';

  @override
  String get teamOff => 'Off for the dispatcher';

  @override
  String get teamOffHint =>
      'The dispatcher hands work in parallel to its teammates, so the panel shows it as their tasks. The other bots keep sub-agents.';

  @override
  String get teamOwn => 'Your own';

  @override
  String get teams => 'Teams';

  @override
  String get teamTemplateNameHint =>
      'Left empty, the template’s name comes back.';

  @override
  String tileCacheRate(int pct) {
    return '$pct% of input from cache';
  }

  @override
  String tileInOut(String input, String output) {
    return '$input in · $output out';
  }

  @override
  String tileUnpriced(String tokens) {
    return '$tokens tokens have no price';
  }

  @override
  String get timeZone => 'Time zone';

  @override
  String timingAt(String when) {
    return 'Once at $when';
  }

  @override
  String timingCron(String expr, String zone) {
    return 'Cron “$expr” ($zone)';
  }

  @override
  String timingDaily(String time, String zone) {
    return 'Every day $time ($zone)';
  }

  @override
  String timingEveryDays(int n) {
    return 'Every $n d';
  }

  @override
  String timingEveryHours(int n) {
    return 'Every $n h';
  }

  @override
  String timingEveryMinutes(int n) {
    return 'Every $n min';
  }

  @override
  String get timingUnknown => 'Custom timing';

  @override
  String timingWeekly(String days, String time, String zone) {
    return '$days $time ($zone)';
  }

  @override
  String tooManyOn(int max) {
    return 'At most $max skills can be on at once. Switch one off first.';
  }

  @override
  String unpaired(String name) {
    return '$name removed.';
  }

  @override
  String unpairTitle(String name) {
    return 'Remove $name?';
  }

  @override
  String get untilLabel => 'Last day';

  @override
  String get untitled => 'Untitled';

  @override
  String updatedN(int n) {
    return 'Updated $n.';
  }

  @override
  String get usage => 'Usage';

  @override
  String get usageChart => 'Tokens by bot';

  @override
  String get usageSub =>
      'Tokens and estimated cost of every bot, task and day: conversations, memory work and context compaction.';

  @override
  String usedBy(int n) {
    String _temp0 = intl.Intl.pluralLogic(
      n,
      locale: localeName,
      other: 'Used by $n bots',
      one: 'Used by 1 bot',
    );
    return '$_temp0';
  }

  @override
  String get usedByNone => 'Not used by any bot yet';

  @override
  String usedByOne(String name) {
    return 'Used by $name';
  }

  @override
  String get useLogin => 'Use it';

  @override
  String vsPrev(String delta) {
    return '$delta vs the period before';
  }

  @override
  String get wd1 => 'Mon';

  @override
  String get wd2 => 'Tue';

  @override
  String get wd3 => 'Wed';

  @override
  String get wd4 => 'Thu';

  @override
  String get wd5 => 'Fri';

  @override
  String get wd6 => 'Sat';

  @override
  String get wd7 => 'Sun';

  @override
  String get weekdays => 'Weekdays';

  @override
  String get welcomeBody =>
      'Each bot has its own avatar, persona, skills, apps and schedules. Bots message each other, and one dispatcher hands out the work.';

  @override
  String get welcomeTitle => 'Build your team of bots';

  @override
  String get when => 'When';

  @override
  String get workChat => 'Conversations';

  @override
  String get workCompaction => 'Context compaction';

  @override
  String get workDream => 'Daily consolidation';

  @override
  String get workMemory => 'Memory summaries';

  @override
  String writeSent(String name) {
    return 'Handed to $name; the skill shows up here when it is written.';
  }

  @override
  String get writeSkillHint =>
      'Describe what the skill should do. The bot writes it in its own conversation (with skill-creator when available) and saves it here.';

  @override
  String get writeSkillPlaceholder =>
      'Describe the skill you want, e.g. every Monday, put last week’s Stripe revenue into a spreadsheet and send it to me';

  @override
  String writeSkillTitle(String name) {
    return 'Let $name write a skill';
  }

  @override
  String get yourTeamsSub =>
      'Hired from a template or made by you. Rename them to fit your business.';

  @override
  String get tryDemo => 'Try the demo';

  @override
  String get tryDemoHint =>
      'A made-up team at work. No computer needed; nothing you change there is saved.';

  @override
  String get demoComputer => 'Demo computer';

  @override
  String get demoComputerHint => 'Made-up data, answered by this phone';

  @override
  String get pushNoGms =>
      'This phone has no Google Play services, so system notifications cannot reach it (as on most Android phones sold in China). Connect Bots to Feishu instead: questions, approvals and reports go to Feishu, which notifies on any phone.';

  @override
  String get pushUseFeishu => 'Use Feishu';

  @override
  String get tabCalibration => 'Calibration';

  @override
  String get segmentZhiyu => 'Zhiyu';

  @override
  String get zhiyuDirect247 => '24×7 Direct';

  @override
  String get zhiyuNavBack => 'Back';

  @override
  String get zhiyuNavReload => 'Reload Zhiyu';

  @override
  String get zhiyuNavHome => 'Zhiyu Home';

  @override
  String get zhiyuFocusFullscreen => 'Focus fullscreen';

  @override
  String get zhiyuExitFullscreen => 'Exit full';

  @override
  String get zhiyuShowBottomBar => 'Show bottom bar';

  @override
  String zhiyuDeepLinkBanner(String batchId) {
    return 'Opened pushed batch #$batchId';
  }

  @override
  String get zhiyuDesktopOfflineNotice =>
      'Desktop is offline, but Zhiyu mobile workbench stays available 24×7.';

  @override
  String zhiyuBlockedExternal(String host) {
    return 'Blocked non-whitelisted navigation ($host)';
  }

  @override
  String get zhiyuNotConfiguredTitle => 'Zhiyu workbench URL not configured';

  @override
  String get zhiyuNotConfiguredBody =>
      'No ZHIYU_WEB_URL or AUTH_BASE_URL was provided at build time. Pass --dart-define=ZHIYU_WEB_URL to enable embedded Zhiyu.';

  @override
  String get zhiyuLoadFailedTitle => 'Could not load Zhiyu workbench';

  @override
  String get recruitingSearchHint => 'Search name, company, summary…';

  @override
  String get recruitingAllJobs => 'All jobs';

  @override
  String get recruitingFilterPending => 'Pending';

  @override
  String get recruitingFilterOnlyOriginal => 'Has original';

  @override
  String get recruitingFilterAgreed => 'Agreed';

  @override
  String get recruitingFilterRejected => 'Rejected';

  @override
  String get recruitingResetFiltersShort => 'Reset';

  @override
  String get recruitingResetFilters => 'Reset filters';

  @override
  String get recruitingRefreshBatches => 'Refresh batches';

  @override
  String get recruitingDirectBatchTag => 'Direct';

  @override
  String get recruitingDirectTag => 'Direct entry';

  @override
  String recruitingBatchCount(int count) {
    return '$count';
  }

  @override
  String get recruitingNoBasicSummary => 'No summary yet';

  @override
  String get recruitingAttPdf => 'PDF original';

  @override
  String get recruitingAttImage => 'Image original';

  @override
  String get recruitingAttWord => 'Word original';

  @override
  String get recruitingAttOnlineOnly => 'Online only';

  @override
  String get recruitingDecisionRecommend => 'Recommend';

  @override
  String get recruitingDecisionReview => 'Review';

  @override
  String get recruitingDecisionReject => 'Reject';

  @override
  String get recruitingDecisionUnrated => 'Unrated';

  @override
  String get recruitingBadgeUnknownLocked => 'Verify · Locked';

  @override
  String get recruitingBadgePushed => 'Pushed';

  @override
  String get recruitingBadgeAgreed => '✓ Agreed';

  @override
  String get recruitingBadgeRejected => '✕ Rejected';

  @override
  String get recruitingBadgeRescued => '↺ Rescued';

  @override
  String get recruitingBadgeUncalibrated => 'Uncalibrated';

  @override
  String get recruitingRevokedTitle => 'Access revoked (401 / 403)';

  @override
  String get recruitingRevokedBody =>
      'This device token was revoked or your OneID session expired. All temporary resume cache files have been wiped.';

  @override
  String get recruitingReauthOneId => 'Sign in with OneID again';

  @override
  String get recruitingRepairComputer => 'Re-pair computer';

  @override
  String get recruitingGoZhiyuShort => 'Open Zhiyu';

  @override
  String recruitingOfflineTitle(String name) {
    return 'Computer “$name” is offline';
  }

  @override
  String get recruitingOfflineBody =>
      'Calibration reads local resumes directly from your desktop (zero cloud storage). Resumes already pushed to Zhiyu remain available 24×7.';

  @override
  String get recruitingOfflineGoZhiyuCta =>
      'Open Zhiyu for pushed resumes (24×7)';

  @override
  String get recruitingReconnect => 'Reconnect';

  @override
  String get recruitingSwitchComputer => 'Switch computer';

  @override
  String get recruitingUpgradeTitle => 'Update desktop DSH';

  @override
  String recruitingUpgradeBody(String name) {
    return 'DSH on “$name” does not support mobile calibration yet. Update desktop DSH to unlock it; Chat, Waiting, Board, and Zhiyu continue to work.';
  }

  @override
  String get recruitingUpgradeGoZhiyuCta => 'Open Zhiyu batches';

  @override
  String get recruitingEmptyFilterTitle => 'No matching candidates';

  @override
  String get recruitingEmptyFilterBody =>
      'Reset filters or pull to refresh the latest batches from your desktop.';

  @override
  String get recruitingEmptyBatchesTitle => 'No calibration batches yet';

  @override
  String get recruitingEmptyBatchesBody =>
      'Once your recruiting assistant captures resumes on desktop, batches appear here.';

  @override
  String get detailPrevCandidate => '‹ Prev';

  @override
  String get detailNextCandidate => 'Next ›';

  @override
  String detailCalibrationNoteLabel(String note) {
    return 'Note: $note';
  }

  @override
  String get detailNoOriginalCaption =>
      'No verified original attachment (download & verify on desktop before pushing to Zhiyu)';

  @override
  String get detailOriginalFileFallback => 'Original resume';

  @override
  String get detailShaVerified => '✓ SHA-256 verified';

  @override
  String get detailViewOriginalCta => 'View original ›';

  @override
  String get detailWordNoticeCta => 'Details ›';

  @override
  String get detailAiSectionTitle => 'AI screening conclusion & evidence';

  @override
  String get detailCollapseEvidence => 'Collapse ▴';

  @override
  String detailExpandEvidence(int count) {
    return 'Evidence ($count) ▾';
  }

  @override
  String get detailNoAiSummary => 'No AI screening summary yet.';

  @override
  String detailGapPrefix(String gap) {
    return '⚠ Gap: $gap';
  }

  @override
  String get detailNotProvided => 'Not provided';

  @override
  String get resumeSectionBasic => 'Basic profile & intent';

  @override
  String get resumeStructuredBadge => 'Structured online resume';

  @override
  String get resumePlainTextBadge => 'Online text resume';

  @override
  String get resumeFieldProfile => 'Profile';

  @override
  String get resumeFieldCityStatus => 'City & status';

  @override
  String get resumeFieldCompany => 'Company';

  @override
  String get resumeFieldTitleSalary => 'Role & salary';

  @override
  String get resumeFieldJobWant => 'Target role: ';

  @override
  String get resumeSectionEducation => 'Education';

  @override
  String get resumeSectionWork => 'Work experience';

  @override
  String get resumeFullTextHint => 'Full text';

  @override
  String get resumeSectionProjects => 'Projects';

  @override
  String get resumeSectionSkillsSelf => 'Skills & summary';

  @override
  String get resumeSectionRawText => 'Online resume text';

  @override
  String get resumeNoOnlineContent => 'No online resume content available.';

  @override
  String get dockAgree => '✓ Agree';

  @override
  String get dockAgreeAi => '✓ Agree AI';

  @override
  String get dockReject => '✕ Reject';

  @override
  String get dockRescue => '↺ Rescue';

  @override
  String get dockPushReady => 'Push Zhiyu';

  @override
  String get dockPushLocked => '🔒 Push Zhiyu';

  @override
  String get dockPushOpenBatch => 'Zhiyu batch ↗';

  @override
  String get dockPushUnknown => '⚠ Verify';

  @override
  String get calDefaultAgreeNote => 'Agreed with AI screening';

  @override
  String get calDefaultAgreeRejectNote => 'Agreed with AI rejection';

  @override
  String get calDefaultRejectNote => 'Marked not a fit';

  @override
  String get calDefaultRescueNote => 'Rescued for review';

  @override
  String get calSyncedRoundToast =>
      'Synced calibration to desktop review round';

  @override
  String get calSyncedLedgerToast =>
      'Synced calibration to desktop talent pool ledger';

  @override
  String get pushLockedNoOriginalToast =>
      'Strategy 2 gate: verify original attachment on desktop before pushing to Zhiyu';

  @override
  String get pushUnknownLockedToast =>
      'Push result unconfirmed (exit code 4). Locked to prevent duplicates—verify in Zhiyu first.';

  @override
  String get viewerWatermarkDefaultUser => 'Internal Review';

  @override
  String get viewerWordProtectLabel => 'Word anti-leak protection';

  @override
  String viewerPageIndicator(int current, int total) {
    return 'Page $current / $total';
  }

  @override
  String get viewerCache304Badge => '304 cached';

  @override
  String get viewerSecurityStrip =>
      'Sandbox viewer · system share & export disabled';

  @override
  String get viewerCacheTtlBadge => 'Auto-wipe >5m bg';

  @override
  String get viewerPrivacyCurtainText => 'Resume privacy protection';

  @override
  String get viewerWordUnsupportedTitle =>
      'Word originals are not rendered natively on mobile';

  @override
  String viewerWordUnsupportedBody(String filename, String size) {
    return 'File: $filename ($size)\nTo prevent resume PII leakage, opening in external apps is disabled. Return to read the full online resume.';
  }

  @override
  String get viewerBackToOnlineResume => 'Back to online resume';

  @override
  String get viewerTooLargeTitle => 'Attachment exceeds 30MB safety limit';

  @override
  String get viewerDownloadFailed => 'Failed to load original attachment';

  @override
  String get viewerRetryDownload => 'Retry download';

  @override
  String get viewerStreamingTitle => 'Streaming encrypted original…';

  @override
  String viewerStreamingProgress(String pct, String loaded) {
    return 'Streaming $pct · $loaded';
  }

  @override
  String get viewerCancelDownload => 'Cancel';

  @override
  String get viewerRenderFailed => 'Failed to render page';

  @override
  String reasonSheetTitleReject(String name) {
    return 'Reject “$name”';
  }

  @override
  String reasonSheetTitleRescue(String name) {
    return 'Rescue “$name”';
  }

  @override
  String get reasonSheetSubRound =>
      'Syncs to desktop review round for job profile calibration';

  @override
  String get reasonSheetSubLedger =>
      'Direct entry (no round): syncs directly to desktop talent pool ledger';

  @override
  String get reasonQuickChipsLabel => 'Quick calibration reasons';

  @override
  String get reasonRejectIndustry => 'Industry mismatch';

  @override
  String get reasonRejectExperience => 'Insufficient core experience';

  @override
  String get reasonRejectEducation => 'Education mismatch';

  @override
  String get reasonRejectSalary => 'Salary expectation too high';

  @override
  String get reasonRejectLocation => 'Location mismatch';

  @override
  String get reasonRejectManagement => 'Lacks cross-team leadership';

  @override
  String get reasonRescueTechMatch => 'Strong core tech match';

  @override
  String get reasonRescueTransferable => 'Strong transferable background';

  @override
  String get reasonRescueAiMisread => 'AI misread education/years';

  @override
  String get reasonRescueStrongProjects => 'High-impact project record';

  @override
  String get reasonCustomLabel => 'One-line custom reason (optional)';

  @override
  String get reasonCustomPlaceholder =>
      'e.g. Strong hands-on depth, lacks cross-team ownership…';

  @override
  String get reasonSaveSyncBtn => 'Save & sync to desktop';

  @override
  String get reasonSubmitWithoutNoteBtn => 'Submit without reason';

  @override
  String get pushSheetTitle => 'Push to Zhiyu (confirm)';

  @override
  String get pushSheetSubtitle =>
      'Strategy 2 gate: verified original + real OneID reviewers + idempotent request';

  @override
  String get pushVerifiedOriginalBadge => '✓ Verified original attachment';

  @override
  String get pushAuthRequiredTitle =>
      'Desktop Zhiyu authorization required (ZHIYU_AUTH_REQUIRED)';

  @override
  String get pushAuthRequiredBody =>
      'Complete OneID authorization on Desktop DSH → Zhiyu tab first, then tap retry below.';

  @override
  String get pushRetryAuthCheck => 'Retry authorization check';

  @override
  String get pushBatchTitleLabel => 'Zhiyu batch title';

  @override
  String get pushReviewersLabel => 'Select real OneID reviewers';

  @override
  String pushSelectedReviewersCount(int count) {
    return '$count selected';
  }

  @override
  String get pushReviewerSearchHint =>
      'Search by name, department, employee no…';

  @override
  String get pushNoReviewersMatched => 'No matching OneID reviewers';

  @override
  String get pushRecommendNoteLabel => 'Recommendation preview';

  @override
  String get pushConfirmBtn => 'Confirm push to Zhiyu';

  @override
  String get pushSuccessTitle => 'Pushed to Zhiyu';

  @override
  String pushSuccessBody(String name) {
    return 'Candidate “$name” and verified original attachment have been submitted to Zhiyu.';
  }

  @override
  String pushSuccessBatchLabel(String batchId) {
    return 'Zhiyu batch: #$batchId';
  }

  @override
  String get pushOpenInZhiyuCta => 'View batch in Zhiyu →';

  @override
  String get pushContinueCalibrationCta => 'Continue calibrating';

  @override
  String get appUpdateRowTitle => 'Version & Updates';

  @override
  String get appUpdateChecking => 'Checking for updates…';

  @override
  String appUpdateFoundBadge(String version) {
    return 'New v$version';
  }

  @override
  String appUpdateUpToDate(String version) {
    return 'You’re up to date ($version)';
  }

  @override
  String get appUpdateCheckFailed =>
      'Could not check for updates. Try again later.';

  @override
  String get appUpdateOptionalTitle => 'Update available';

  @override
  String get appUpdateForceTitle => 'Update required';

  @override
  String get appUpdateForceSubtitle =>
      'This version is no longer supported. Please update to continue.';

  @override
  String appUpdateVersionTransition(String current, String latest) {
    return '$current → $latest';
  }

  @override
  String appUpdateSizeLabel(String size) {
    return 'Package size: $size';
  }

  @override
  String get appUpdateChangelogTitle => 'What’s new';

  @override
  String get appUpdateDefaultChangelog =>
      'Includes stability improvements and bug fixes.';

  @override
  String get appUpdateNowBtn => 'Update now';

  @override
  String get appUpdateLaterBtn => 'Later';

  @override
  String get appUpdateRetryBtn => 'Try again';

  @override
  String get appUpdateCancelDownloadBtn => 'Cancel download';

  @override
  String get appUpdateDownloading => 'Downloading update…';

  @override
  String get appUpdateVerifying => 'Verifying package integrity…';

  @override
  String get appUpdatePermissionHint =>
      'Allow DSH Bots to install unknown apps in system settings, then return and tap Continue install.';

  @override
  String get appUpdateOpenSettingsBtn => 'Open install settings';

  @override
  String get appUpdateContinueInstallBtn => 'Continue install';

  @override
  String get appUpdateIosOtaHint =>
      'System installation has been triggered. If no prompt appeared, tap Open install page in Safari.';

  @override
  String get appUpdateIosOpenSafariBtn => 'Open install page in Safari';

  @override
  String get appUpdateIosTestFlightHint =>
      'Opened TestFlight. Tap Update there to finish.';

  @override
  String get appUpdateErrorChecksum =>
      'Package SHA-256 verification failed. The corrupted file was deleted; please try again.';

  @override
  String get appUpdateErrorNetwork =>
      'Network error. Check your connection and try again.';

  @override
  String get appUpdateErrorInstall =>
      'Could not launch the system installer. Please try again.';

  @override
  String get appUpdateErrorLaunch =>
      'Could not open the install link. Please try again.';

  @override
  String appUpdateErrorGeneric(String detail) {
    return 'Update failed: $detail';
  }

  @override
  String get appUpdateSignOutEscape => 'Sign out';

  @override
  String get pushRecommendedJobLabel =>
      'Target recommended job (cross-job supported)';

  @override
  String get pushRecommendedJobHint =>
      'Type or pick an active / configured job…';

  @override
  String get pushCrossJobBadge => 'Cross-job';

  @override
  String get pushResetOriginalJob => 'Reset job';

  @override
  String pushCrossJobHint(String from, String to) {
    return 'From “$from” → “$to”; creates a new Zhiyu batch with source traceability';
  }

  @override
  String get pushTitleManualKept => 'Custom title kept';

  @override
  String get pushJobStatusActive => 'Active';

  @override
  String get pushCrossJobAutoNoteHint =>
      'Source platform & original job traceability will be appended automatically';

  @override
  String get pushSelectedReviewersEmptyHint =>
      'None selected — search repeatedly to add multiple reviewers';

  @override
  String get pushRecentReviewersHeader => 'Recent reviewers (multi-select)';

  @override
  String get pushReviewerSearchGuide =>
      'Search by name, dept, or employee no (multi-select supported)';

  @override
  String get pushClearAllReviewers => 'Clear';

  @override
  String pushConfirmBtnWithReviewers(int count) {
    return 'Confirm push ($count reviewers)';
  }

  @override
  String get detailTabAttachment => 'Original';

  @override
  String get detailTabTextAi => 'Text & AI';

  @override
  String get detailOnlineOnlyTag => 'Online only';

  @override
  String get detailSwitchToTextAi => 'View Text & AI summary';

  @override
  String get segmentAiPhone => 'AI Phone';

  @override
  String get aiPhoneKpiCalling => 'Calling';

  @override
  String get aiPhoneKpiConnected => 'Connected';

  @override
  String get aiPhoneKpiUnreached => 'Unreached';

  @override
  String get aiPhoneFilterAll => 'All';

  @override
  String get aiPhoneFilterCalling => 'Calling';

  @override
  String get aiPhoneFilterConnected => 'Connected';

  @override
  String get aiPhoneFilterUnreached => 'Unreached';

  @override
  String get aiPhoneStatusCalling => 'Calling';

  @override
  String get aiPhoneStatusConnected => 'Connected';

  @override
  String get aiPhoneStatusUnreached => 'Unreached';

  @override
  String get aiPhoneStatusUnknown => 'Verify';

  @override
  String get aiPhoneStatusFailed => 'Failed';

  @override
  String get aiPhoneWindowIn => '09:00–21:00 Active';

  @override
  String get aiPhoneWindowOut => '21:00–09:00 Quiet';

  @override
  String get aiPhoneEmptyTitle => 'No AI phone calls yet';

  @override
  String get aiPhoneEmptyBody =>
      'Start single-candidate AI calls on your desktop Beisen workbench or via @beisen; completed summaries sync here automatically.';

  @override
  String aiPhoneOfflineTitle(String name) {
    return 'Computer “$name” is offline';
  }

  @override
  String get aiPhoneOfflineBody =>
      'AI Phone readback requires your paired desktop DSH to be online. Zhiyu remains 24×7 directly available.';

  @override
  String aiPhoneOfflineLastSynced(String time) {
    return 'Last synced: $time';
  }

  @override
  String get aiPhoneOfflineNeverSynced =>
      'Last synced: Not synced in this session';

  @override
  String get aiPhoneOfflineGoZhiyuCta => 'Open Zhiyu (24×7 available)';

  @override
  String get aiPhoneOfflineRetryCta => 'Retry computer link';

  @override
  String aiPhoneOfflineCachedHeader(int count) {
    return 'Last cached snapshot (read-only · $count)';
  }

  @override
  String get aiPhoneUpgradeTitle => 'Desktop DSH upgrade needed';

  @override
  String aiPhoneUpgradeBody(String name) {
    return '“$name” does not yet expose the AI Phone readback bridge. Upgrade desktop DSH to view call summaries on mobile.';
  }

  @override
  String get aiPhoneDetailTitle => 'Call Details';

  @override
  String get aiPhoneRefreshReadback => 'Refresh readback';

  @override
  String get aiPhoneFollowUpBeisen => 'Follow up in @beisen';

  @override
  String get aiPhoneReadbackCacheHit =>
      'Loaded from GetTaskHistoryV2 cache · 0 writes · 0 redials';

  @override
  String get aiPhoneReadbackPulled => 'Refreshed call readback · 0 redials';

  @override
  String aiPhoneReadbackFailed(String detail) {
    return 'Readback refresh failed: $detail';
  }

  @override
  String get aiPhoneSlotMismatchTitle =>
      'Selected slot differs from offered slots — HR verify';

  @override
  String get aiPhoneSlotMatchedBadge => 'Matched preflight slot';

  @override
  String get aiPhoneCallingBannerTitle =>
      'AIRecruiter call in progress · polling every 12s (0 redials)';

  @override
  String get aiPhoneCallingBannerBody =>
      'Summary will auto-sync and notify @beisen once the call ends.';

  @override
  String get aiPhoneUnknownBannerTitle =>
      'Status unverified (outcome_unknown) · locked against redial';

  @override
  String get aiPhoneUnknownBannerBody =>
      'Tap “Refresh readback” below for read-only reconciliation.';

  @override
  String get aiPhoneUnreachedBannerTitle =>
      'Candidate did not answer · 0 auto-redials';

  @override
  String get aiPhoneUnreachedBannerBody =>
      'Follow up via @beisen if you want to confirm a new time window.';

  @override
  String get aiPhoneSummaryTitle => 'AI Call Summary';

  @override
  String get aiPhoneSummaryEmpty =>
      'No structured summary available yet. Tap “Refresh readback” below to check.';

  @override
  String get aiPhoneCitationsTitle => 'Transcript Citations';

  @override
  String get aiPhoneAuditTitle =>
      'Read-only Audit Trail (1 dial max · 0 retries)';

  @override
  String get aiPhonePushedToBeisenBadge => 'Auto-pushed to @beisen';

  @override
  String get aiPhoneBotMissingFallback =>
      '@beisen is not configured on this computer; opened @zp instead.';

  @override
  String get aiPhoneNoChatBotAvailable =>
      'No @beisen or @zp bot found on this computer.';

  @override
  String get recruitingZhiyuInterview => 'Zhiyu · Interview';

  @override
  String get recruitingZhiyuReject => 'Zhiyu · Reject';

  @override
  String get recruitingZhiyuHold => 'Zhiyu · Hold';

  @override
  String get recruitingZhiyuPending => 'Zhiyu · Pending';

  @override
  String get recruitingZhiyuCardTitle => 'Zhiyu Business Screening';

  @override
  String get recruitingZhiyuNoNote => 'No reviewer comment';

  @override
  String get recruitingZhiyuPendingHint =>
      'Waiting for hiring manager review in Zhiyu';

  @override
  String get recruitingZhiyuRefreshTooltip => 'Refresh Zhiyu screening results';

  @override
  String get recruitingZhiyuSyncing => 'Syncing Zhiyu results…';

  @override
  String get recruitingZhiyuDegradedAuth =>
      'Desktop Zhiyu login expired; showing cached results';

  @override
  String get recruitingZhiyuDegradedOffline =>
      'Zhiyu unreachable; showing cached results';

  @override
  String get recruitingZhiyuOpenBatch => 'Open batch in Zhiyu';

  @override
  String recruitingOfflineCachedSnapshotToggle(int count) {
    return 'View last cached snapshot (read-only · $count)';
  }

  @override
  String get recruitingOfflineCachedSnapshotHide => 'Hide cached snapshot';

  @override
  String recruitingOfflineLastSynced(String time) {
    return 'Last synced: $time';
  }

  @override
  String get recruitingAllAccounts => 'All accounts';

  @override
  String get recruitingPrimaryAccountFallback => 'Primary';

  @override
  String get recruitingAccountLoggedOut => 'Logged out';

  @override
  String recruitingAccountLoggedOutEmptyTitle(String account) {
    return '$account is logged out';
  }

  @override
  String get recruitingAccountLoggedOutEmptyBody =>
      'Sign in to this account slot on your desktop DSH client to sync candidates.';

  @override
  String get jobPromptsTitle => 'Screening Criteria';

  @override
  String get jobPromptsEntryManage => 'Manage';

  @override
  String jobPromptsEntryNeedsAttention(int count) {
    return '$count active need attention';
  }

  @override
  String get jobPromptsEntryAllReady => 'All active jobs ready';

  @override
  String jobPromptsEntryDirectJump(String job, String status) {
    return 'Open “$job” · $status';
  }

  @override
  String get jobPromptsEntryAllLink => 'All';

  @override
  String get jobPromptsEntryLegacyHint => 'Desktop plugin update needed';

  @override
  String get jobPromptsEntryOfflineHint => 'Computer offline · read-only';

  @override
  String get jobPromptsSearchHint => 'Search job title, keywords…';

  @override
  String get jobPromptsFilterAll => 'All';

  @override
  String get jobPromptsFilterNeedsAttention => 'Needs fix';

  @override
  String get jobPromptsFilterCalibrating => 'Calibrating';

  @override
  String get jobPromptsFilterCalibrated => 'Finalized';

  @override
  String get jobPromptsFilterOffline => 'Offline';

  @override
  String get jobPromptsAllPlatforms => 'All platforms';

  @override
  String get jobPromptsStatusMissing => 'Unconfigured';

  @override
  String get jobPromptsStatusDraft => 'Draft';

  @override
  String get jobPromptsStatusCalibrating => 'Calibrating';

  @override
  String get jobPromptsStatusCalibrated => 'Finalized';

  @override
  String get jobPromptsLifecycleActive => 'Active';

  @override
  String get jobPromptsLifecycleOffline => 'Offline';

  @override
  String get jobPromptsLifecycleUnknown => 'Unknown';

  @override
  String jobPromptsQualityOk(int chars) {
    return 'Ready · $chars chars';
  }

  @override
  String get jobPromptsQualityMissing => 'No criteria · sourcing paused';

  @override
  String jobPromptsQualityIncomplete(int chars) {
    return 'Incomplete · $chars/200 chars';
  }

  @override
  String get jobPromptsConflictBadge => 'Duplicate conflict · merge on desktop';

  @override
  String get jobPromptsAutoPushBadge => 'Auto-push ON';

  @override
  String jobPromptsAutoPushReadOnlyBanner(int count) {
    return 'Auto-push to Zhiyu is ON ($count reviewers) · edit settings on desktop';
  }

  @override
  String jobPromptsFeedbackReadyTag(int count) {
    return 'AI Suggest · $count notes';
  }

  @override
  String jobPromptsOfflineBanner(String time) {
    return 'Computer offline · read-only snapshot (last synced $time) · editing disabled';
  }

  @override
  String get jobPromptsOfflineBannerNoTime =>
      'Computer offline · read-only snapshot · editing disabled';

  @override
  String get jobPromptsUpgradeTitle => 'Desktop plugin update needed';

  @override
  String jobPromptsUpgradeBody(String name) {
    return '“$name” is running an older recruiting plugin that does not support editing screening criteria on mobile yet. Reviewing resumes and 24x7 Zhiyu continue to work normally.';
  }

  @override
  String get jobPromptsEmptyTitle => 'No matching job criteria';

  @override
  String get jobPromptsEmptyBody =>
      'Adjust filters or sync active jobs on desktop to manage criteria here.';

  @override
  String get jobPromptsHistoryBtn => 'History';

  @override
  String get jobPromptsQualityGateReady => 'Complete · ready to finalize';

  @override
  String get jobPromptsQualityGateIncomplete => 'Not ready to finalize';

  @override
  String get jobPromptsQualityGateMissing => 'Missing screening criteria';

  @override
  String jobPromptsCheckChars(int chars) {
    return '$chars/200 chars';
  }

  @override
  String get jobPromptsCheckCore => 'Core reqs';

  @override
  String get jobPromptsCheckExcl => 'Exclusions';

  @override
  String get jobPromptsPromptSectionTitle => 'Master Screening Criteria';

  @override
  String get jobPromptsPromptPlaceholder =>
      'Describe core requirements, must-haves, transferable background, and explicit exclusion redlines (>=200 chars)…';

  @override
  String get jobPromptsHideKeyboard => 'Done';

  @override
  String get jobPromptsKeywordsSectionTitle => 'Platform Search Keywords';

  @override
  String jobPromptsKeywordsConfiguredCount(int configured, int total) {
    return '$configured/$total platforms';
  }

  @override
  String get jobPromptsKeywordsHint => 'Separate with commas (up to 30)';

  @override
  String get jobPromptsZhilianHint =>
      'Single short skill words only (e.g. STM32, C/C++, RTOS)';

  @override
  String jobPromptsZhilianWarn(int count) {
    return 'Zhilian search accepts 1 short keyword at a time. $count multi-word or noise entries detected.';
  }

  @override
  String jobPromptsZhilianCleanBtn(int count) {
    return 'Split into $count short words';
  }

  @override
  String get jobPromptsExcludedTitle => 'Excluded Companies (Optional)';

  @override
  String jobPromptsExcludedCount(int count) {
    return '$count/50';
  }

  @override
  String get jobPromptsExcludedHint => 'Enter company name (>=2 chars)';

  @override
  String get jobPromptsExcludedAdd => 'Add';

  @override
  String get jobPromptsDockAiRefine => 'AI Refine';

  @override
  String get jobPromptsDockSave => 'Save';

  @override
  String get jobPromptsDockFinalize => 'Finalize';

  @override
  String get jobPromptsDockHandoff => 'Send to @zp';

  @override
  String get jobPromptsOfflineDockNote =>
      'Computer offline · read-only preview';

  @override
  String get jobPromptsLeaveTitle => 'Unsaved changes';

  @override
  String get jobPromptsLeaveBody =>
      'You have unsaved edits to this job\'s screening criteria.';

  @override
  String get jobPromptsLeaveContinue => 'Keep editing';

  @override
  String get jobPromptsLeaveSave => 'Save draft';

  @override
  String get jobPromptsLeaveDiscard => 'Discard';

  @override
  String get jobPromptsShrinkTitle => 'Protect complete criteria';

  @override
  String jobPromptsShrinkBody(int existing, int incoming) {
    return 'Existing criteria has $existing effective chars, while your edit has only $incoming chars (below 200 or missing exclusions). Keep core thresholds or confirm shrinking.';
  }

  @override
  String get jobPromptsShrinkKeepEditing => 'Keep completing';

  @override
  String get jobPromptsShrinkConfirm => 'Confirm shrink';

  @override
  String get jobPromptsIncompleteTitle =>
      'Criteria incomplete for finalization';

  @override
  String get jobPromptsIncompleteReturn => 'Back to edit';

  @override
  String jobPromptsConflictTitle(int current) {
    return 'Version conflict (latest v$current)';
  }

  @override
  String jobPromptsConflictBody(int current, int expected) {
    return 'This job was updated to v$current elsewhere while you edited v$expected. Load the latest version with your draft copied, or overwrite as a newer version (v$current remains preserved in Version History and can be restored anytime).';
  }

  @override
  String jobPromptsConflictLoadLatest(int current) {
    return 'Copy draft & load v$current';
  }

  @override
  String jobPromptsConflictOverwrite(int current) {
    return 'Overwrite as new version (keeps v$current in history)';
  }

  @override
  String jobPromptsFinalizeSuccessTitle(int version) {
    return 'Criteria finalized (v$version)';
  }

  @override
  String get jobPromptsFinalizeSuccessBody =>
      'Saved as finalized standard. Desktop auto-push settings remain untouched. You can prefill a sourcing instruction for @zp (not sent automatically).';

  @override
  String get jobPromptsFinalizeGoZp => 'Sourcing in @zp';

  @override
  String get jobPromptsFinalizeStay => 'Stay here';

  @override
  String get jobPromptsZpMissingFallback =>
      '@zp bot was not found on this computer. Check your Bots list in Chat.';

  @override
  String get jobPromptsAiBadge => 'AI Suggestion';

  @override
  String get jobPromptsAiTitle => 'AI Calibration Refine';

  @override
  String get jobPromptsAiScopeNote =>
      'Strictly scoped to this job and account (cross-job samples isolated).';

  @override
  String jobPromptsAiSampleSummary(int total, int selected) {
    return 'Total $total notes · sending top $selected (max 20)';
  }

  @override
  String get jobPromptsAiSampleEmpty =>
      'No calibration feedback recorded for this job yet. Review candidates or enter a direction hint below.';

  @override
  String get jobPromptsAiExtraHintLabel => 'Optional refinement hint';

  @override
  String get jobPromptsAiExtraHintPlaceholder =>
      'e.g. Require hands-on mass production experience, exclude pure app-layer roles…';

  @override
  String get jobPromptsAiGenerateBtn => 'Generate AI Diff Preview';

  @override
  String get jobPromptsAiGenerating => 'Generating Diff preview…';

  @override
  String get jobPromptsAiPreviewNotice =>
      'Preview only — nothing is saved until you confirm below.';

  @override
  String get jobPromptsAiMergeKeywords => 'Merge suggested platform keywords';

  @override
  String get jobPromptsAiTabDiff => 'Line Diff';

  @override
  String get jobPromptsAiTabEdit => 'Edit Final';

  @override
  String get jobPromptsAiDiscard => 'Discard';

  @override
  String get jobPromptsAiApplyDraft => 'Save Draft';

  @override
  String get jobPromptsAiApplyFinalize => 'Finalize';

  @override
  String get jobPromptsAiNoInputError =>
      'Mark at least 1 candidate in Calibration or enter a short refinement hint first.';

  @override
  String get jobPromptsAiFailedHint =>
      'Your existing screening criteria and hint were not modified.';

  @override
  String get jobPromptsHistoryTitle => 'Version History (Last 15)';

  @override
  String get jobPromptsHistoryEmpty =>
      'No saved revisions yet. Versions are recorded automatically on save.';

  @override
  String get jobPromptsHistoryCurrent => 'Current';

  @override
  String get jobPromptsHistoryRollbackBtn => 'Restore this version';

  @override
  String jobPromptsHistoryRollbackConfirmTitle(int version) {
    return 'Restore to v$version?';
  }

  @override
  String jobPromptsHistoryRollbackConfirmBody(int version, int next) {
    return 'This creates a new version (v$next) with v$version\'s criteria and keywords. Your current version stays in history.';
  }

  @override
  String jobPromptsSavedToast(int version) {
    return 'Saved criteria v$version';
  }

  @override
  String jobPromptsRolledBackToast(int target, int next) {
    return 'Restored v$target as new v$next';
  }

  @override
  String recruitingLoadMoreBatches(int remaining) {
    return 'Load more batches ($remaining remaining)';
  }

  @override
  String get recruitingLoadingMore => 'Loading more batches…';

  @override
  String recruitingAllBatchesLoaded(int total) {
    return 'All $total batches loaded';
  }

  @override
  String get jobPromptsLoadingDetail => 'Loading criteria details…';
}
