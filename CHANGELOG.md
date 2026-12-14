# Changelog

## [0.11.0](https://github.com/maxcorrads/hivemind/compare/v0.10.0...v0.11.0) (2026-12-14)


### ⚠ BREAKING CHANGES

* **routing:** Jev advice is removed. Migration 46 deletes the Jev call log, routing audit and evidence runs; the server no longer reads adaptive-routing.json.

### Features

* **launch:** offer GPT-6.2 Sol/Astra, GPT-6.1 Terra and Claude Fable 5.2, and Codex's ultra effort ([#400](https://github.com/maxcorrads/hivemind/issues/400)) ([b42ab22](https://github.com/maxcorrads/hivemind/commit/b42ab22d58bc7ca7c97a0b977a69090f54cc727c))
* **launch:** offer GPT-6.3 Astra and Codex's persistent effort ([#411](https://github.com/maxcorrads/hivemind/issues/411)) ([32fe813](https://github.com/maxcorrads/hivemind/commit/32fe813a5c25b6bdb3c2904c1904f813581d9c70))
* **launch:** type a model by hand with Custom model… ([#413](https://github.com/maxcorrads/hivemind/issues/413)) ([efb359e](https://github.com/maxcorrads/hivemind/commit/efb359ee0ac1fa6d609e4522263030117d7e54b5))
* **mcp:** declare annotations for every tool ([#395](https://github.com/maxcorrads/hivemind/issues/395)) ([54cd201](https://github.com/maxcorrads/hivemind/commit/54cd2015883e55c278ad89c37452217ee7ad9fe4)), closes [#394](https://github.com/maxcorrads/hivemind/issues/394)
* **routing:** remove the Jev routing advice ([#397](https://github.com/maxcorrads/hivemind/issues/397)) ([e82d922](https://github.com/maxcorrads/hivemind/commit/e82d92252057a019f235b4652fad4427791cdea0))


### Bug Fixes

* **accounts:** the usage forecast takes now and names the age of an old read ([#386](https://github.com/maxcorrads/hivemind/issues/386)) ([#387](https://github.com/maxcorrads/hivemind/issues/387)) ([b618177](https://github.com/maxcorrads/hivemind/commit/b6181771b9b5ecfeebaf697ea42ab4571e5e416e))
* **deps:** bump cross-spawn and ws to clear npm audit ([#412](https://github.com/maxcorrads/hivemind/issues/412)) ([7186bec](https://github.com/maxcorrads/hivemind/commit/7186becf11dbbe0dd98765b2c6adda2e6145fb20))
* **mcp:** give the MCP server a minute to start, and have agents check again before giving up ([#388](https://github.com/maxcorrads/hivemind/issues/388)) ([#389](https://github.com/maxcorrads/hivemind/issues/389)) ([157ab48](https://github.com/maxcorrads/hivemind/commit/157ab480b551c24c92dc5280f986b8e97231427b))


### Performance Improvements

* **mcp:** send tools/list without $schema and the regex beside each UUID format ([#391](https://github.com/maxcorrads/hivemind/issues/391)) ([#392](https://github.com/maxcorrads/hivemind/issues/392)) ([990a27d](https://github.com/maxcorrads/hivemind/commit/990a27dd41647475df792f76e30190f28f54c03e))

## [0.10.0](https://github.com/maxcorrads/hivemind/compare/v0.9.1...v0.10.0) (2026-10-27)


### Features

* **files:** attachments of any type, served inline only from a safe list ([#367](https://github.com/maxcorrads/hivemind/issues/367)) ([fefdd86](https://github.com/maxcorrads/hivemind/commit/fefdd86d64a3fbafde2e859ca7fdd86b5c7c7f39))
* **remote-hosts:** accounts on hosts (plan step 5) ([#378](https://github.com/maxcorrads/hivemind/issues/378)) ([9fea193](https://github.com/maxcorrads/hivemind/commit/9fea19332d0294a980105b7246477390a8eec10e))
* **remote-hosts:** attach a host's session in the app and in Terminal.app ([#377](https://github.com/maxcorrads/hivemind/issues/377)) ([d758a87](https://github.com/maxcorrads/hivemind/commit/d758a872268ac58d58dddfb8edfe6266d5809e42))
* **remote-hosts:** hosts, host connection and remote runtime (plan step 2) ([#368](https://github.com/maxcorrads/hivemind/issues/368)) ([36bdddd](https://github.com/maxcorrads/hivemind/commit/36bddddbcd27f8e70954ea36ab82e35c9e2bc88d))
* **remote-hosts:** launch on a host (plan step 3) ([#376](https://github.com/maxcorrads/hivemind/issues/376)) ([685b9ee](https://github.com/maxcorrads/hivemind/commit/685b9ee520cdd90e313dcd25727165a3434b261a))
* **server:** agent-only listener for remote hosts ([#366](https://github.com/maxcorrads/hivemind/issues/366)) ([68fd0f5](https://github.com/maxcorrads/hivemind/commit/68fd0f520b5782993c62b9479a6d6a3d165d80c1))


### Bug Fixes

* **deps:** bump body-parser and fast-uri to clear npm audit ([#374](https://github.com/maxcorrads/hivemind/issues/374)) ([5be46eb](https://github.com/maxcorrads/hivemind/commit/5be46ebd22018c66427b0220661b454eab4fbbcc))


### Documentation

* a step-by-step guide to running agents on a second Mac ([#380](https://github.com/maxcorrads/hivemind/issues/380)) ([9c498e3](https://github.com/maxcorrads/hivemind/commit/9c498e3842bbf16c38890e8daac4750bba6195d3))
* **remote-hosts:** all six plan steps are shipped ([#379](https://github.com/maxcorrads/hivemind/issues/379)) ([5b51230](https://github.com/maxcorrads/hivemind/commit/5b5123075c81ea887cc0135130b14f34ab3b3ced))
* **remote-hosts:** design for running agents on a second Mac over SSH, and attachments of any type ([#365](https://github.com/maxcorrads/hivemind/issues/365)) ([c719327](https://github.com/maxcorrads/hivemind/commit/c719327562be55337fe7b131990a46619d05f34e))

## [0.9.1](https://github.com/maxcorrads/hivemind/compare/v0.9.0...v0.9.1) (2026-10-22)


### Bug Fixes

* **a11y:** name the rail projects and popover summaries by content, not aria-label ([#362](https://github.com/maxcorrads/hivemind/issues/362)) ([b043e2b](https://github.com/maxcorrads/hivemind/commit/b043e2b5a4481ec36588f593c921410de572f2a9))
* **launch:** Find last conversations skips Codex subagent threads ([#358](https://github.com/maxcorrads/hivemind/issues/358)) ([5e8c2ef](https://github.com/maxcorrads/hivemind/commit/5e8c2ef285d8cf350eaa14dcc673cc208c0ee3d6))

## [0.9.0](https://github.com/maxcorrads/hivemind/compare/v0.8.0...v0.9.0) (2026-10-14)


### Features

* **accounts:** account catalog, API and Accounts sheet ([#321](https://github.com/maxcorrads/hivemind/issues/321)) ([#327](https://github.com/maxcorrads/hivemind/issues/327)) ([a22a6dd](https://github.com/maxcorrads/hivemind/commit/a22a6dd4bf7b419be95e1964410208a684cc9eac))
* **accounts:** Claude shadow homes sharing transcripts across logins ([#324](https://github.com/maxcorrads/hivemind/issues/324)) ([#330](https://github.com/maxcorrads/hivemind/issues/330)) ([45c6aab](https://github.com/maxcorrads/hivemind/commit/45c6aab7f9a6a3fdccb838bed186d1aacc81305e))
* **accounts:** Codex shadow homes with Prepare before login ([#323](https://github.com/maxcorrads/hivemind/issues/323)) ([#329](https://github.com/maxcorrads/hivemind/issues/329)) ([9bcafa5](https://github.com/maxcorrads/hivemind/commit/9bcafa5eab22f3564dbde80af58c6f6ccb5de50a))
* **accounts:** contracts for named Codex and Claude accounts ([#320](https://github.com/maxcorrads/hivemind/issues/320)) ([#326](https://github.com/maxcorrads/hivemind/issues/326)) ([9d8b3ff](https://github.com/maxcorrads/hivemind/commit/9d8b3ffa2dd5444b95e20d49dd9c67dfdb5922db))
* **accounts:** forecast when each quota window runs out, and show what is left ([#319](https://github.com/maxcorrads/hivemind/issues/319)) ([#342](https://github.com/maxcorrads/hivemind/issues/342)) ([01e9d2f](https://github.com/maxcorrads/hivemind/commit/01e9d2f47a848e9f5f7fa25bf58ae4af3421207e))
* **accounts:** pick an account per launch and start sessions under it ([#322](https://github.com/maxcorrads/hivemind/issues/322)) ([#328](https://github.com/maxcorrads/hivemind/issues/328)) ([66ec1ce](https://github.com/maxcorrads/hivemind/commit/66ec1ceb75b75a390fbdc8bd806defc7a1cccced))
* **accounts:** usage probe and dashboard for every account ([#325](https://github.com/maxcorrads/hivemind/issues/325)) ([#331](https://github.com/maxcorrads/hivemind/issues/331)) ([5039740](https://github.com/maxcorrads/hivemind/commit/5039740e0def4707443404f6593ff9f1579c6b0d))
* **launch:** each Resume card can choose its own software, and Haiku 5.5 for Claude ([#344](https://github.com/maxcorrads/hivemind/issues/344)) ([3e0e72d](https://github.com/maxcorrads/hivemind/commit/3e0e72d12d83aaa75f6e01b8b31765f26e19e3c8))
* **launch:** resume each employee's own CLI conversation, found from local transcripts ([#349](https://github.com/maxcorrads/hivemind/issues/349)) ([9d3c503](https://github.com/maxcorrads/hivemind/commit/9d3c503d60974c37544ea24a96923339058cde27))


### Bug Fixes

* **accounts:** a stale read whose pace already ran the window out says so ([#319](https://github.com/maxcorrads/hivemind/issues/319)) ([#343](https://github.com/maxcorrads/hivemind/issues/343)) ([a82a8d4](https://github.com/maxcorrads/hivemind/commit/a82a8d419a10948dd1379fb584be026bc58c4bdc))
* **deps:** patch proxy-addr, ip-address and fast-uri advisories ([#336](https://github.com/maxcorrads/hivemind/issues/336)) ([2f6769c](https://github.com/maxcorrads/hivemind/commit/2f6769cc865ead38172249de8f0dc0caf51d33c4))
* **launch:** Resume leaves out archived employees, and task-bound workers get Resume… ([#351](https://github.com/maxcorrads/hivemind/issues/351)) ([55a36cc](https://github.com/maxcorrads/hivemind/commit/55a36cc0faf4e6022840b2b0f0c60d68643d64c8))
* **mcp:** zero-token idle listening for Cursor through its stop hook ([#341](https://github.com/maxcorrads/hivemind/issues/341)) ([be92787](https://github.com/maxcorrads/hivemind/commit/be9278735028b0708d77cdbfd1d841965e03d13c))


### Performance Improvements

* **read-state:** index replies by thread and author, so the snapshot stops blocking the server ([#345](https://github.com/maxcorrads/hivemind/issues/345)) ([da0100c](https://github.com/maxcorrads/hivemind/commit/da0100c14ca499bd7c3f21993693d888f2e736f9))
* **read-state:** leave archived channels out of the unread walk ([#347](https://github.com/maxcorrads/hivemind/issues/347)) ([f5ae013](https://github.com/maxcorrads/hivemind/commit/f5ae013e8487f78bc770f697fd086155e929843e))
* **read-state:** pace read-state refetches and cover the unread walk, so agents stop timing out ([#346](https://github.com/maxcorrads/hivemind/issues/346)) ([b7ae649](https://github.com/maxcorrads/hivemind/commit/b7ae649411f41ffb2db2b1cf34b4717616478f29))

## [0.8.0](https://github.com/maxcorrads/hivemind/compare/v0.7.0...v0.8.0) (2026-09-29)


### ⚠ BREAKING CHANGES

* **rooms:** room contracts are {instructions, coordinator, participants: string[]}; room_event drops summarize, archive's running choice and reopen's resumeSources. Restart MCP clients to pick up the new tool descriptions.

### Features

* **rooms:** one-click channel archive that closes everything, single-text contracts ([#313](https://github.com/maxcorrads/hivemind/issues/313)) ([d3f9541](https://github.com/maxcorrads/hivemind/commit/d3f95414426944dba496dc85770ed3c525c92711))

## [0.7.0](https://github.com/maxcorrads/hivemind/compare/v0.6.0...v0.7.0) (2026-09-29)


### Features

* **bots:** unify integrations with composable capabilities ([#254](https://github.com/maxcorrads/hivemind/issues/254)) ([ab40428](https://github.com/maxcorrads/hivemind/commit/ab40428eef62981a7d02419dbc74c7df467c6930))


### Bug Fixes

* **deps:** migrate markdown-it to 15.0.2 with bundled types ([#305](https://github.com/maxcorrads/hivemind/issues/305)) ([837e991](https://github.com/maxcorrads/hivemind/commit/837e991bb1f40e9ba1b6625c2a3a7d14a6f4767c))
* **ui:** restore thread width on initial shell mount ([#312](https://github.com/maxcorrads/hivemind/issues/312)) ([5579331](https://github.com/maxcorrads/hivemind/commit/557933148407a0d3c82347cc454065a626490298))

## [0.6.0](https://github.com/maxcorrads/hivemind/compare/v0.5.0...v0.6.0) (2026-09-28)


### ⚠ BREAKING CHANGES

* **orchestration:** Restart every agent MCP client after upgrading. Codex profiles must forward HIVEMIND_ROLE.

### Features

* add Claude Sonnet 5.5 to launch models ([#308](https://github.com/maxcorrads/hivemind/issues/308)) ([1fbbb30](https://github.com/maxcorrads/hivemind/commit/1fbbb301c87f150d31eb583e690747dce2263f7d))
* **codex:** print a Codex MCP block and map unlabelled agents to their session ([#263](https://github.com/maxcorrads/hivemind/issues/263)) ([dd97243](https://github.com/maxcorrads/hivemind/commit/dd9724380e491336fc2859afa45b1cc60869afd4))
* **ios:** iOS/iPadOS app and remote gateway with QR pairing ([#256](https://github.com/maxcorrads/hivemind/issues/256)) ([63c3c84](https://github.com/maxcorrads/hivemind/commit/63c3c84e61d3096f3bfdbe6b76937c4562e3ea4f))
* **launch:** offer Claude Opus 5.5 and GPT-6 Sol and Luna ([#260](https://github.com/maxcorrads/hivemind/issues/260)) ([f3f6c65](https://github.com/maxcorrads/hivemind/commit/f3f6c65acf230af54e25a558b42adc49cf02ccb3))
* **launch:** pass an OpenCode Go API key to launched agents ([#261](https://github.com/maxcorrads/hivemind/issues/261)) ([cdeb306](https://github.com/maxcorrads/hivemind/commit/cdeb3065a59640552629c80fda4e97915277ed82))
* **launch:** pass environment variables to launched agents ([#264](https://github.com/maxcorrads/hivemind/issues/264)) ([a77dc69](https://github.com/maxcorrads/hivemind/commit/a77dc6935e205501ad11dca08fb91ece245d091a))
* **macos:** native UI and menu-bar server apps, agents in tmux with an in-app terminal ([#253](https://github.com/maxcorrads/hivemind/issues/253)) ([bf44e56](https://github.com/maxcorrads/hivemind/commit/bf44e5635e9592e758e017665c93ed4dc9ddf526))
* **orchestration:** complete agent orchestration and role-scoped MCP ([b8cf006](https://github.com/maxcorrads/hivemind/commit/b8cf006dbf635b3c375bc983f5887886c0b1a12d))
* **terminals:** redesign the Terminals sheet as project rows with Terminate all ([#262](https://github.com/maxcorrads/hivemind/issues/262)) ([5f64304](https://github.com/maxcorrads/hivemind/commit/5f643040729290cddbc7ec400b74aa16a65a566d))
* **ui:** neutral redesign with project-rail and single-sidebar layouts ([#251](https://github.com/maxcorrads/hivemind/issues/251)) ([b11136b](https://github.com/maxcorrads/hivemind/commit/b11136bf893643aae8178eba8e9afc297338fcec))


### Bug Fixes

* keep host turns active while awaiting Hivemind mail ([#302](https://github.com/maxcorrads/hivemind/issues/302)) ([6955c38](https://github.com/maxcorrads/hivemind/commit/6955c38935933b13bc427e9c0a3bada9c99426ef)), closes [#258](https://github.com/maxcorrads/hivemind/issues/258)
* **launch:** add Grok 4.7 Cursor model choices ([#255](https://github.com/maxcorrads/hivemind/issues/255)) ([84f5e2d](https://github.com/maxcorrads/hivemind/commit/84f5e2dc52a560815b359976445137ff91fc5b84))
* **launch:** keep the terminal session label out of launch-environment ([#265](https://github.com/maxcorrads/hivemind/issues/265)) ([8f0e583](https://github.com/maxcorrads/hivemind/commit/8f0e5832695cbfdde37d4aaaa12fd1c6185a768c))
* **macos:** launch agents in an interactive login shell ([#259](https://github.com/maxcorrads/hivemind/issues/259)) ([41bf099](https://github.com/maxcorrads/hivemind/commit/41bf099ce930995c60cd585b1023e3e4c2b23594))
* **macos:** refresh the Remote Access submenu when its state changes ([#257](https://github.com/maxcorrads/hivemind/issues/257)) ([c8810d9](https://github.com/maxcorrads/hivemind/commit/c8810d9398ee235acc8debcfdf31aa7e841f2e94))
* omit empty environments from native worker launches ([#301](https://github.com/maxcorrads/hivemind/issues/301)) ([87f5e19](https://github.com/maxcorrads/hivemind/commit/87f5e195959c3d51ab27c84f139629fbbf1606b7)), closes [#277](https://github.com/maxcorrads/hivemind/issues/277)
* open threads at latest replies and resize sidebar and thread panes ([#307](https://github.com/maxcorrads/hivemind/issues/307)) ([d24b541](https://github.com/maxcorrads/hivemind/commit/d24b541fc62068cbb999c9c48c2a22396ea67ba9))

## [0.5.0](https://github.com/maxcorrads/hivemind/compare/v0.4.0...v0.5.0) (2026-09-25)


### ⚠ BREAKING CHANGES

* **decisions:** the MCP tools request_human_decision, get_decisions and decision_event and the /api/agent/decisions and /api/ui/decisions routes are gone; migration 30 deletes stored decision requests.
* **projects:** start empty until Human creates a project ([#242](https://github.com/maxcorrads/hivemind/issues/242))

### Features

* license Hivemind under the Apache License 2.0, including earlier versions ([#248](https://github.com/maxcorrads/hivemind/issues/248)) ([8b09c9f](https://github.com/maxcorrads/hivemind/commit/8b09c9f9689e038bfc1ee282a7eaa7db41332a65))
* **decisions:** remove the Human decision queue ([#247](https://github.com/maxcorrads/hivemind/issues/247)) ([eb493e0](https://github.com/maxcorrads/hivemind/commit/eb493e02af16a36392f8be51758ee42d41cea6f5))
* **projects:** start empty until Human creates a project ([#242](https://github.com/maxcorrads/hivemind/issues/242)) ([ddcd245](https://github.com/maxcorrads/hivemind/commit/ddcd245df224bf0cc0e76f81af8030d3a88c95e7))
* **ui:** jump from unread badges to the latest unread message ([#241](https://github.com/maxcorrads/hivemind/issues/241)) ([6bffc56](https://github.com/maxcorrads/hivemind/commit/6bffc56fd8751162d1096616d7e34631cb419cfe))
* **ui:** open the mention list on a bare @ ([#246](https://github.com/maxcorrads/hivemind/issues/246)) ([8ed7823](https://github.com/maxcorrads/hivemind/commit/8ed7823240375065812d786236c41da4e2a81bdb))
* **ui:** show the Routing log only while Jev is enabled ([#249](https://github.com/maxcorrads/hivemind/issues/249)) ([5c643a6](https://github.com/maxcorrads/hivemind/commit/5c643a6590a948b8ee38a3021e38566a62522b0b))


### Bug Fixes

* **ci:** restore main after projects, restart and license changes ([#245](https://github.com/maxcorrads/hivemind/issues/245)) ([5444751](https://github.com/maxcorrads/hivemind/commit/5444751ef26a45a692483955363b72efaf93bb26))
* **delivery:** keep pending waits recoverable across server restart ([#240](https://github.com/maxcorrads/hivemind/issues/240)) ([480fe13](https://github.com/maxcorrads/hivemind/commit/480fe1375cc4fc1ba0deb57041e9320129cb9a54))

## [0.4.0](https://github.com/maxcorrads/hivemind/compare/v0.3.0...v0.4.0) (2026-09-24)


### ⚠ BREAKING CHANGES

* **routing:** the Human send response no longer carries adaptiveStates; jevAdvice is absent instead of null when there is no usable advice; PUT /api/ui/adaptive-routing rejects fallback and topologyFallback; the benchmark:topology:study script is removed.
* **mcp:** the old MCP tool names are gone; restart agents' MCP clients after upgrading.

### Features

* **agents:** remove agents as transactional tombstones that keep history ([#233](https://github.com/maxcorrads/hivemind/issues/233)) ([ea6d100](https://github.com/maxcorrads/hivemind/commit/ea6d10099aff784befed36daf9648c630bc367f9)), closes [#215](https://github.com/maxcorrads/hivemind/issues/215)
* **mcp:** consolidate duplicate tools, drop executionId, fix #name, guard attach ([#229](https://github.com/maxcorrads/hivemind/issues/229)) ([927a0fc](https://github.com/maxcorrads/hivemind/commit/927a0fc2f022cbd8f9cfa141c323058545e4a5d4)), closes [#218](https://github.com/maxcorrads/hivemind/issues/218)
* **routing:** take Jev off the send path and make it fully optional ([#234](https://github.com/maxcorrads/hivemind/issues/234)) ([9e56de6](https://github.com/maxcorrads/hivemind/commit/9e56de64abb30452f1cfba64df8cd72b5045ef76)), closes [#214](https://github.com/maxcorrads/hivemind/issues/214)
* **storage:** add indexes, batch hot queries and a 30-day configurable retention ([#230](https://github.com/maxcorrads/hivemind/issues/230)) ([212d13c](https://github.com/maxcorrads/hivemind/commit/212d13c1a23a20217c21ac9dbfa3fc74191f8b6d)), closes [#217](https://github.com/maxcorrads/hivemind/issues/217)
* **ui:** accessibility pass, loading/empty/error states and OS theme ([#228](https://github.com/maxcorrads/hivemind/issues/228)) ([d5117bb](https://github.com/maxcorrads/hivemind/commit/d5117bbfe626e081f302c34421a494b3d4166321)), closes [#220](https://github.com/maxcorrads/hivemind/issues/220)
* **ui:** channel tabs, task stepper, one-click decisions and thread header ([#232](https://github.com/maxcorrads/hivemind/issues/232)) ([62aaeba](https://github.com/maxcorrads/hivemind/commit/62aaebaf15eadde8dc78f9b0b3874d66b34dbb49)), closes [#224](https://github.com/maxcorrads/hivemind/issues/224)
* **ui:** mobile layout with full-screen screens and bottom tabs ([#226](https://github.com/maxcorrads/hivemind/issues/226)) ([466adee](https://github.com/maxcorrads/hivemind/commit/466adeec9f15c6f9ea9c3265b309a7864cb376af)), closes [#223](https://github.com/maxcorrads/hivemind/issues/223)
* **ui:** server-backed For you Activity feed and Unread that matches the badges ([#235](https://github.com/maxcorrads/hivemind/issues/235)) ([0a6418a](https://github.com/maxcorrads/hivemind/commit/0a6418a0fb8dc0ea49f0a99de67217765c70f05e))
* **ui:** Slack-style message stream with grouping, markdown, dividers and cards ([#231](https://github.com/maxcorrads/hivemind/issues/231)) ([4b02e57](https://github.com/maxcorrads/hivemind/commit/4b02e5736aea66065afc17d7638875db45f8d52c)), closes [#221](https://github.com/maxcorrads/hivemind/issues/221)
* **ui:** Slack-style navigation with project rail, Cmd+K switcher and badges ([#237](https://github.com/maxcorrads/hivemind/issues/237)) ([6e3113a](https://github.com/maxcorrads/hivemind/commit/6e3113a7b861fcc58410caba1c37ea15b5a23c62))


### Bug Fixes

* **server:** transactional Telegram outbox, infallible post-commit listeners, single-instance lock ([#238](https://github.com/maxcorrads/hivemind/issues/238)) ([8bac931](https://github.com/maxcorrads/hivemind/commit/8bac931a212026a665bafd84f4ed9d92d16a339c))
* **ui:** hide the queue badge when the queued count is unknown ([#239](https://github.com/maxcorrads/hivemind/issues/239)) ([717388b](https://github.com/maxcorrads/hivemind/commit/717388b72456712e608b22f1b0ddb523b1dd4e0e))
* **ui:** reliable sends, render performance, realtime coalescing, keyboard mentions ([#236](https://github.com/maxcorrads/hivemind/issues/236)) ([1581717](https://github.com/maxcorrads/hivemind/commit/15817178838cf13be2d99456d1b3e66c615f3db8)), closes [#219](https://github.com/maxcorrads/hivemind/issues/219)

## [0.3.0](https://github.com/maxcorrads/hivemind/compare/v0.2.0...v0.3.0) (2026-09-23)


### ⚠ BREAKING CHANGES

* **routing:** nothing is enforced any more; clients relying on 409 admission, the lock endpoint, routing/lockScope, the directive or adaptiveRouting must stop doing so.
* **mcp:** rewrite agent instructions with one home per rule ([#185](https://github.com/maxcorrads/hivemind/issues/185))
* **identity:** resume no longer requires or reads a saved token, and the agent credential endpoints under /api/ui/projects/:project/agents are removed.

### Features

* add explicit Human-only Jev connection diagnostics ([#140](https://github.com/maxcorrads/hivemind/issues/140)) ([f20019b](https://github.com/maxcorrads/hivemind/commit/f20019b32020b46ec3194b22cb8d67beb6cd8e79))
* **benchmark:** add isolated paired-study runner for the Phase 2 topology protocol ([#197](https://github.com/maxcorrads/hivemind/issues/197)) ([dd4a80c](https://github.com/maxcorrads/hivemind/commit/dd4a80c54daee5879e8f3131a38f0fa2b4f0e251))
* **identity:** resume brains and workers by name without credentials ([#144](https://github.com/maxcorrads/hivemind/issues/144)) ([11e8fe8](https://github.com/maxcorrads/hivemind/commit/11e8fe8b98a2aeabeef1a1135f2753d6a606a8ff))
* **mcp:** rewrite agent instructions with one home per rule ([#185](https://github.com/maxcorrads/hivemind/issues/185)) ([aec45a4](https://github.com/maxcorrads/hivemind/commit/aec45a4697a4e7fac7909380a544dfb7689345df)), closes [#149](https://github.com/maxcorrads/hivemind/issues/149) [#165](https://github.com/maxcorrads/hivemind/issues/165)
* **observability:** surface evidence-collector health and capture completeness ([#196](https://github.com/maxcorrads/hivemind/issues/196)) ([f570b60](https://github.com/maxcorrads/hivemind/commit/f570b60962876e1e7013e61458eb074048053510))
* raise message body limit to 20,000 characters ([#206](https://github.com/maxcorrads/hivemind/issues/206)) ([08669dc](https://github.com/maxcorrads/hivemind/commit/08669dc72ec88f4c1bac9a745d7bc4d3a289ffdd))
* **routing:** make Jev advisory-only ([#212](https://github.com/maxcorrads/hivemind/issues/212)) ([dcbfe75](https://github.com/maxcorrads/hivemind/commit/dcbfe756dcb0d57fc3046ec2ee07cb6354d211f8))
* **routing:** route every Human request to a brain through Jev ([#142](https://github.com/maxcorrads/hivemind/issues/142)) ([95952bd](https://github.com/maxcorrads/hivemind/commit/95952bd77b6782a5357a3f6276143db094f72330))
* **routing:** support a pinned Jev model identifier for reproducible evaluation ([#194](https://github.com/maxcorrads/hivemind/issues/194)) ([e885670](https://github.com/maxcorrads/hivemind/commit/e88567006a5bc0a8c95556201c38efb1988d18a8))
* **ui:** add a Human-only Jev call history section ([#143](https://github.com/maxcorrads/hivemind/issues/143)) ([cb9370f](https://github.com/maxcorrads/hivemind/commit/cb9370f1281e6030acd13f113db53e6800597932))
* **ui:** add a Routing log, a visible Launch agent entry and cursor paging for Jev history ([#176](https://github.com/maxcorrads/hivemind/issues/176)) ([a9aa055](https://github.com/maxcorrads/hivemind/commit/a9aa055688284e8705c80fabe08d0eefce67e9b6)), closes [#164](https://github.com/maxcorrads/hivemind/issues/164) [#153](https://github.com/maxcorrads/hivemind/issues/153) [#161](https://github.com/maxcorrads/hivemind/issues/161)
* **ui:** keep archived channels in a collapsible sidebar section ([#213](https://github.com/maxcorrads/hivemind/issues/213)) ([d48a10d](https://github.com/maxcorrads/hivemind/commit/d48a10d068e7211122ee2273dafbe88d496980af))
* **ui:** show draining executions in the Routing panel ([#186](https://github.com/maxcorrads/hivemind/issues/186)) ([c440b54](https://github.com/maxcorrads/hivemind/commit/c440b54e6bd95a0a6edf796c9c39df82aaef64ae))


### Bug Fixes

* **coordination:** unblock workers and report committed agent actions ([#180](https://github.com/maxcorrads/hivemind/issues/180)) ([547680f](https://github.com/maxcorrads/hivemind/commit/547680fa88561d9f2281f257af9e14e26453bbc6))
* **mcp:** spell out action shapes for task_event, room_event and decision_event ([#205](https://github.com/maxcorrads/hivemind/issues/205)) ([487b377](https://github.com/maxcorrads/hivemind/commit/487b377cfd3a4bd5ed2a94e79bd72ec8d849036b))
* **routing:** ask Jev for one joint plan instead of topology and budget separately ([#208](https://github.com/maxcorrads/hivemind/issues/208)) ([c755738](https://github.com/maxcorrads/hivemind/commit/c7557381fb1c98910c8e26b344fbfae343708dcf)), closes [#207](https://github.com/maxcorrads/hivemind/issues/207)
* **routing:** let superseded executions drain instead of blocking Human requests ([#182](https://github.com/maxcorrads/hivemind/issues/182)) ([658ed53](https://github.com/maxcorrads/hivemind/commit/658ed539b697b340dd3b8e99400fcbbb3b145cca))
* **routing:** treat incoherent Jev answers as uncertain and label fallbacks precisely ([#210](https://github.com/maxcorrads/hivemind/issues/210)) ([c584db6](https://github.com/maxcorrads/hivemind/commit/c584db639ff86e55e83dd53e722e4a1a86ed26f6)), closes [#209](https://github.com/maxcorrads/hivemind/issues/209)
* **ui:** self-host fonts, hold the thread-open scroll anchor and gate merges on the browser suite ([#177](https://github.com/maxcorrads/hivemind/issues/177)) ([99ad6d5](https://github.com/maxcorrads/hivemind/commit/99ad6d549a93730c9c458ab4ce76d7f73921e4b7)), closes [#154](https://github.com/maxcorrads/hivemind/issues/154) [#155](https://github.com/maxcorrads/hivemind/issues/155)
* **ui:** show sent messages and preserve thread scroll position ([#139](https://github.com/maxcorrads/hivemind/issues/139)) ([16ef62e](https://github.com/maxcorrads/hivemind/commit/16ef62ee5c7b7fca95f5d673202e1ee1f3a2c6b1))

## [0.2.0](https://github.com/maxcorrads/hivemind/compare/v0.1.0...v0.2.0) (2026-09-22)


### Features

* **benchmark:** add Human decision queue evaluation ([#124](https://github.com/maxcorrads/hivemind/issues/124)) ([c0453ad](https://github.com/maxcorrads/hivemind/commit/c0453adcb8201c13ee422e18f604fb35dfb06759))
* **coordination:** add isolated Codex pilot runner ([#108](https://github.com/maxcorrads/hivemind/issues/108)) ([5c24766](https://github.com/maxcorrads/hivemind/commit/5c24766bf4040930e39968f36feea2315cbe30aa))
* **coordination:** integrate structured tasks, rooms and targeted notifications ([#85](https://github.com/maxcorrads/hivemind/issues/85)) ([cde4d8e](https://github.com/maxcorrads/hivemind/commit/cde4d8eba8c80bbe39e3e6f6afd6970f7141604f))
* **decisions:** add task-bound Human decision queue ([#100](https://github.com/maxcorrads/hivemind/issues/100)) ([2dcc5f7](https://github.com/maxcorrads/hivemind/commit/2dcc5f7383a1172ef787989dbcd3b6ee2620b1bc))
* integrate project-scoped bots plugins and credential security ([#83](https://github.com/maxcorrads/hivemind/issues/83)) ([def8e09](https://github.com/maxcorrads/hivemind/commit/def8e091d639f542c8608474cea121c0000965e9))
* **names:** expand and verify 500 unique agent identities ([#45](https://github.com/maxcorrads/hivemind/issues/45)) ([63bdb18](https://github.com/maxcorrads/hivemind/commit/63bdb18c0705909234a7928488cc1fb061da199c))
* **observability:** collect and export Phase 2 Jev attempt evidence ([#131](https://github.com/maxcorrads/hivemind/issues/131)) ([37d50ac](https://github.com/maxcorrads/hivemind/commit/37d50ac3e0e8bec36cee2881306e81bd39beab05))
* **routing:** add continuous capacity-aware Jev topology routing ([#129](https://github.com/maxcorrads/hivemind/issues/129)) ([05454b4](https://github.com/maxcorrads/hivemind/commit/05454b4462f3485f372c6ec229de95b79b9dfc83))
* **routing:** add opt-in capabilities and explainable worker suggestions ([#95](https://github.com/maxcorrads/hivemind/issues/95)) ([ebd4e4c](https://github.com/maxcorrads/hivemind/commit/ebd4e4c26849639a0ae75233d44de2961bf7997b))
* **routing:** add optional active Jev orchestration routing ([#126](https://github.com/maxcorrads/hivemind/issues/126)) ([fb56437](https://github.com/maxcorrads/hivemind/commit/fb56437020144d2801bcabe4b2c14054ae0b9887))
* **tasks:** add advisory claims and accepted prerequisite gates ([#94](https://github.com/maxcorrads/hivemind/issues/94)) ([176b70c](https://github.com/maxcorrads/hivemind/commit/176b70c025f4107e8fbf4837783b91527aefc6c5))
* **tasks:** persist versioned checkpoints and bounded resume handoffs ([#92](https://github.com/maxcorrads/hivemind/issues/92)) ([7301e33](https://github.com/maxcorrads/hivemind/commit/7301e33025cfe73ab0f04deead37d414f7316d05))
* **timeline:** add redacted coordination provenance and replay ([#101](https://github.com/maxcorrads/hivemind/issues/101)) ([2f946f6](https://github.com/maxcorrads/hivemind/commit/2f946f66239ec0e0010f5a13ba5c1f090a9ba69a))


### Bug Fixes

* **api:** validate inputs and bound JSON upload and client resources ([#91](https://github.com/maxcorrads/hivemind/issues/91)) ([cd59b0c](https://github.com/maxcorrads/hivemind/commit/cd59b0c2f5e60136e75d1ee9a725f3bbff66ded8))
* **ci:** clean up edge release notes ([abdf87d](https://github.com/maxcorrads/hivemind/commit/abdf87d629d6547de7c64b222a90b51f9b137493))
* **ci:** make release packaging robust ([e49e335](https://github.com/maxcorrads/hivemind/commit/e49e335d5ee6f74344fa92bb0b2be4f8ae462eca))
* **coordination:** bootstrap Human session in room pilot ([#111](https://github.com/maxcorrads/hivemind/issues/111)) ([a370e2d](https://github.com/maxcorrads/hivemind/commit/a370e2d26f19903cae7bf7b064218bc6c59e563f))
* **coordination:** correct cumulative OpenCode token accounting ([#118](https://github.com/maxcorrads/hivemind/issues/118)) ([7f16640](https://github.com/maxcorrads/hivemind/commit/7f1664078c0221025733c47ae5ce786c90da48d2))
* **coordination:** disable Codex memory in pilot seats ([#109](https://github.com/maxcorrads/hivemind/issues/109)) ([1e95699](https://github.com/maxcorrads/hivemind/commit/1e9569963e4df9286b36d32007079c7b8429a40c))
* **coordination:** make room pilot valid across hosts ([#110](https://github.com/maxcorrads/hivemind/issues/110)) ([1c30863](https://github.com/maxcorrads/hivemind/commit/1c30863ff6d3785f9d71d5a02a30a1cd5ecbef24))
* **coordination:** pin OpenCode trial workspace and usage ([#116](https://github.com/maxcorrads/hivemind/issues/116)) ([015a44c](https://github.com/maxcorrads/hivemind/commit/015a44c69845f65a11e814550610bda893f5ff59))
* **coordination:** support OpenCode 1.18 CLI ([#115](https://github.com/maxcorrads/hivemind/issues/115)) ([0bc507b](https://github.com/maxcorrads/hivemind/commit/0bc507b6bf2cd153e4b1b6b24a3d92d8e991ddd3))
* **delivery:** integrate reliable bounded inbox delivery ([#78](https://github.com/maxcorrads/hivemind/issues/78)) ([1d7b9e5](https://github.com/maxcorrads/hivemind/commit/1d7b9e5d1ef4a7c73c973428616d4937f850d8c5))
* **files:** rebase bounded file handling onto current main ([#62](https://github.com/maxcorrads/hivemind/issues/62)) ([9170138](https://github.com/maxcorrads/hivemind/commit/91701385d760a4f96f92f5fa9355214cb18f8498))
* **identity:** scope credentials and require explicit Human recovery ([#90](https://github.com/maxcorrads/hivemind/issues/90)) ([30f8fee](https://github.com/maxcorrads/hivemind/commit/30f8feebf677f1d6b98641156980798441b64e2a))
* **messaging:** persist idempotent sends and desired-state reactions ([#89](https://github.com/maxcorrads/hivemind/issues/89)) ([80a128f](https://github.com/maxcorrads/hivemind/commit/80a128f7024a6ec3648591198e621843ad5aaa82))
* **realtime:** bound slow sockets and live conversation windows ([#63](https://github.com/maxcorrads/hivemind/issues/63)) ([5df9817](https://github.com/maxcorrads/hivemind/commit/5df9817d357a5f537e09c5ecbc694af0b8db91fd))
* **release:** gate stable releases with draft PRs ([f51b2b7](https://github.com/maxcorrads/hivemind/commit/f51b2b707c5dd3d3c4716d29777f1ebc0bfdb330))
* **release:** keep stable releases pre-1.0 ([4a7f4bf](https://github.com/maxcorrads/hivemind/commit/4a7f4bf5d4f55c6e88e8fca9b3a16619b1d3971e))
* **storage:** make migrations and membership changes atomic and recoverable ([#56](https://github.com/maxcorrads/hivemind/issues/56)) ([53ffbcd](https://github.com/maxcorrads/hivemind/commit/53ffbcdf8aced6563c2cf7dcf24382dcffff17bc))
* **telegram:** authenticate realtime health regression ([#84](https://github.com/maxcorrads/hivemind/issues/84)) ([0ed01a5](https://github.com/maxcorrads/hivemind/commit/0ed01a518b413396637e9d639957808f35ba02dd))
* **ui:** clarify navigation and prevent accidental modal dismissal ([#138](https://github.com/maxcorrads/hivemind/issues/138)) ([0ad88d7](https://github.com/maxcorrads/hivemind/commit/0ad88d79b24f014b15cd3a08cede44d8b1553b8f))
* **ui:** coalesce presence and fence authenticated realtime connections ([#80](https://github.com/maxcorrads/hivemind/issues/80)) ([c2532ab](https://github.com/maxcorrads/hivemind/commit/c2532ab80781845c1efb9d713db300d6f50ea249))
* **ui:** improve bot avatar contrast in dark mode ([#127](https://github.com/maxcorrads/hivemind/issues/127)) ([90a4134](https://github.com/maxcorrads/hivemind/commit/90a413417bcb29d23d528c7d9c93020f470657b3)), closes [#122](https://github.com/maxcorrads/hivemind/issues/122)
* **ui:** integrate scoped read receipts with current realtime stack ([#86](https://github.com/maxcorrads/hivemind/issues/86)) ([4ad8fd5](https://github.com/maxcorrads/hivemind/commit/4ad8fd5905847f34cfd0a20c72eacc95bb6f82bb))


### Performance Improvements

* **mcp:** reduce recoverable coordination tool errors ([#123](https://github.com/maxcorrads/hivemind/issues/123)) ([e65f385](https://github.com/maxcorrads/hivemind/commit/e65f3858a23b8f0c4d14e14d15af0aed913ded23))
* **storage:** integrate scoped and batched hydration ([#64](https://github.com/maxcorrads/hivemind/issues/64)) ([bae04e3](https://github.com/maxcorrads/hivemind/commit/bae04e3efa07f70a756d9cb2118cc0cb3139d814))
