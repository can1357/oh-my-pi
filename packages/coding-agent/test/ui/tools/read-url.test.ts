import { readUrlPresenter } from "../../../src/ui/tools/read-url";
import { toolScreenSuite } from "./screens";

/** The corpus drove the URL-read renderer directly (no `read` dispatch): no merge, no frameless default. */

toolScreenSuite({ dir: "tools/read-url", name: "read", presenter: readUrlPresenter });
