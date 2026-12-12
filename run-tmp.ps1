Set-Location C:\LiTT\homepage-black
git add -A
git commit -m "fix(studio): approval surfacing, publish bound, web search fallback, archetype build gate" -m "Approval PiP reads Waiting for your approval, opens mobile chat sheet, tap scrolls to card. deploy.preview alias covered by no-unprompted-publish guard; publish status elapsed + bounded failure. Keyless web search gains Bing fallback when DuckDuckGo bot-checks, relevance-filtered; what-about follow-ups browse. Topic packs and site.compose default on in every lane; pack-attached raw HTML page writes refused and steered to site.compose (demo archetype)."
git rev-parse HEAD
git push origin fix/studio-layout-dark-candidate
git ls-remote origin fix/studio-layout-dark-candidate
git status --short
