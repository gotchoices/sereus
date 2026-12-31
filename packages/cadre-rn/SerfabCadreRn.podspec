# The kit's native code for React Native apps (the Sereus folder), autolinked by React Native.
require "json"

package = JSON.parse(File.read(File.join(__dir__, "package.json")))

Pod::Spec.new do |s|
  s.name         = "SerfabCadreRn"
  s.version      = package["version"]
  s.summary      = "Native parts of @serfab/cadre-rn: the Sereus folder."
  s.homepage     = "https://github.com/gotchoices/sereus"
  s.license      = package["license"]
  s.authors      = package["author"]
  s.platforms    = { :ios => "15.1" }
  s.source       = { :git => "https://github.com/gotchoices/sereus.git", :tag => "v#{s.version}" }
  s.source_files = "ios/**/*.{h,m,mm,swift}"
  s.swift_version = "5.0"
  s.pod_target_xcconfig = { "DEFINES_MODULE" => "YES" }

  install_modules_dependencies(s)
end
