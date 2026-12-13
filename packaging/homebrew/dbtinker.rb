# Homebrew Cask template for dbtinker
#
# After GitHub Release v0.1.0 finishes building the macOS .dmg assets:
# 1. Download both DMGs and compute their SHA-256 hashes:
#      shasum -a 256 dbtinker_0.1.0_aarch64.dmg dbtinker_0.1.0_x64.dmg
# 2. Replace the `sha256` placeholders below with the real checksums.
# 3. Publish this file as `Casks/dbtinker.rb` in `https://github.com/alfabytes/homebrew-tap`
#    so macOS users can install with:
#      brew tap alfabytes/tap
#      brew install --cask dbtinker

cask "dbtinker" do
  arch arm: "aarch64", intel: "x64"

  version "0.1.0"
  sha256 arm:   "REPLACE_WITH_AARCH64_DMG_SHA256",
         intel: "REPLACE_WITH_X64_DMG_SHA256"

  url "https://github.com/alfabytes/dbtinker/releases/download/v#{version}/dbtinker_#{version}_#{arch}.dmg",
      verified: "github.com/alfabytes/dbtinker/"
  name "dbtinker"
  desc "Lightweight open-source cross-platform desktop database client"
  homepage "https://github.com/alfabytes/dbtinker"

  livecheck do
    url :url
    strategy :github_latest
  end

  depends_on macos: ">= :catalina"

  app "dbtinker.app"

  zap trash: [
    "~/Library/Application Support/dev.dbtinker.client",
    "~/Library/Caches/dev.dbtinker.client",
    "~/Library/Preferences/dev.dbtinker.client.plist",
    "~/Library/Saved Application State/dev.dbtinker.client.savedState",
  ]

  caveats <<~EOS
    dbtinker is an open-source build without Apple notarization.
    If macOS Gatekeeper blocks the first launch, run:
      xattr -cr /Applications/dbtinker.app
  EOS
end
