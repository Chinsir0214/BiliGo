# Bundled Tools

Pinned tool versions, download URLs, and SHA-256 checksums for Windows x64 (`win32-x64`) are defined in [tool-versions.json](tool-versions.json).

## Windows x64

From the repository root, download and verify `yt-dlp.exe` and `ffmpeg.exe` into `tools/` per [tool-versions.json](tool-versions.json):

```powershell
pwsh -File scripts/fetch-tools.ps1
```

Verify existing local binaries offline:

```powershell
npm run verify:tools
# or: pwsh -File scripts/fetch-tools.ps1 -VerifyOnly
```

FFmpeg-Builds retains monthly builds for two years per its [release retention policy](https://github.com/FFmpeg-Builds/FFmpeg-Builds#release-retention-policy); once an upstream tag expires, update [tool-versions.json](tool-versions.json) for fresh downloads (verified local binaries continue to work).

## macOS and Linux

Automated fetching is only provided for Windows x64. On macOS and Linux, manually download matching binaries, verify upstream checksums, place `yt-dlp` and `ffmpeg` in `tools/`, and grant execute permissions.
