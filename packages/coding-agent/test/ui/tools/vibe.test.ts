import "../../../src/ui/styles/tools/vibe";
import {
	vibeKillPresenter,
	vibeListPresenter,
	vibeSendPresenter,
	vibeSpawnPresenter,
	vibeWaitPresenter,
} from "../../../src/ui/tools/vibe";
import { toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/vibe_spawn", name: "vibe_spawn", presenter: vibeSpawnPresenter });
toolScreenSuite({ dir: "tools/vibe_send", name: "vibe_send", presenter: vibeSendPresenter });
toolScreenSuite({ dir: "tools/vibe_wait", name: "vibe_wait", presenter: vibeWaitPresenter });
toolScreenSuite({ dir: "tools/vibe_kill", name: "vibe_kill", presenter: vibeKillPresenter });
toolScreenSuite({ dir: "tools/vibe_list", name: "vibe_list", presenter: vibeListPresenter });
