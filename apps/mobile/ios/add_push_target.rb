# Adds notifications to the Xcode project (run once; kept for reference): the push plugin, the shared Web Push code,
# the entitlements, the placeholder string, and the Notification Service Extension target embedded in the app.
# Uses the xcodeproj gem that CocoaPods ships: GEM_HOME=$(ls -d /opt/homebrew/Cellar/cocoapods/*/libexec | tail -1) ruby add_push_target.rb
require 'xcodeproj'

path = File.join(__dir__, 'Runner.xcodeproj')
project = Xcodeproj::Project.open(path)
runner = project.targets.find { |t| t.name == 'Runner' }
abort 'already done' if project.targets.any? { |t| t.name == 'NotificationService' }
main = project.main_group
runner_group = main['Runner']

# The app: the plugin, the shared code, entitlements, the placeholder string.
plugin = runner_group.new_file('PushPlugin.swift')
runner.source_build_phase.add_file_reference(plugin)
shared = main.new_group('Shared', 'Shared')
webpush = shared.new_file('WebPush.swift')
runner.source_build_phase.add_file_reference(webpush)
runner_group.new_file('Runner.entitlements')
runner.build_configurations.each { |c| c.build_settings['CODE_SIGN_ENTITLEMENTS'] = 'Runner/Runner.entitlements' }
strings = runner_group.new_variant_group('Localizable.strings')
%w[en zh-Hans].each { |lang| strings.new_file("#{lang}.lproj/Localizable.strings").name = lang }
runner.resources_build_phase.add_file_reference(strings)
project.root_object.known_regions = (project.root_object.known_regions | %w[en zh-Hans Base])

# The extension.
ext = project.new_target(:app_extension, 'NotificationService', :ios, '16.0', nil, :swift)
group = main.new_group('NotificationService', 'NotificationService')
ext.source_build_phase.add_file_reference(group.new_file('NotificationService.swift'))
ext.source_build_phase.add_file_reference(webpush)
group.new_file('Info.plist')
group.new_file('NotificationService.entitlements')
bases = runner.build_configurations.to_h { |c| [c.name, c.base_configuration_reference] }
ext.build_configurations.each do |c|
  c.base_configuration_reference = bases[c.name] || bases['Release']
  s = c.build_settings
  s['PRODUCT_BUNDLE_IDENTIFIER'] = ENV.fetch('APPLE_BUNDLE_ID', 'cn.com.ciqtek.dshbots') + '.NotificationService'
  s['PRODUCT_NAME'] = '$(TARGET_NAME)'
  s['INFOPLIST_FILE'] = 'NotificationService/Info.plist'
  s['CODE_SIGN_ENTITLEMENTS'] = 'NotificationService/NotificationService.entitlements'
  s['CODE_SIGN_STYLE'] = 'Automatic'
  s['DEVELOPMENT_TEAM'] = ENV.fetch('APPLE_TEAM_ID', '')
  s['IPHONEOS_DEPLOYMENT_TARGET'] = '16.0'
  s['SWIFT_VERSION'] = '5.0'
  s['TARGETED_DEVICE_FAMILY'] = '1,2'
  s['SKIP_INSTALL'] = 'YES'
  s['GENERATE_INFOPLIST_FILE'] = 'NO'
  s['LD_RUNPATH_SEARCH_PATHS'] = ['$(inherited)', '@executable_path/Frameworks', '@executable_path/../../Frameworks']
  s['APPLICATION_EXTENSION_API_ONLY'] = 'YES'
  s['SWIFT_ACTIVE_COMPILATION_CONDITIONS'] = 'DEBUG $(inherited)' if c.name == 'Debug'
end
# Flutter's xcconfig wants these for the extension too.
ext.build_configurations.find { |c| c.name == 'Profile' } || begin
  profile = ext.add_build_configuration('Profile', :release)
  profile.build_settings.merge!(ext.build_configurations.find { |c| c.name == 'Release' }.build_settings)
  profile.base_configuration_reference = bases['Profile']
end

# Embedded in the app, before Flutter's Thin Binary script (after it, Xcode reports a cycle).
runner.add_dependency(ext)
embed = project.new(Xcodeproj::Project::Object::PBXCopyFilesBuildPhase)
embed.name = 'Embed Foundation Extensions'
embed.symbol_dst_subfolder_spec = :plug_ins
build_file = embed.add_file_reference(ext.product_reference)
build_file.settings = { 'ATTRIBUTES' => ['RemoveHeadersOnCopy'] }
thin = runner.build_phases.index { |p| p.display_name == 'Thin Binary' } || runner.build_phases.length
runner.build_phases.insert(thin, embed)

project.save
puts 'added'
