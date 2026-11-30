import "../../../src/ui/styles/tools/wait";
import { waitPresenter } from "../../../src/ui/tools/wait";
import { toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/wait", name: "wait", presenter: waitPresenter });
