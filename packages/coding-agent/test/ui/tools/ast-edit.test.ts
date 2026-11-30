import { astEditPresenter } from "../../../src/ui/tools/ast-edit";
import { toolScreenSuite } from "./screens";

/** The corpus records the old renderer's `inline` ("no background box"), which never framed the transcript block. */

toolScreenSuite({ dir: "tools/ast_edit", name: "ast_edit", presenter: { ...astEditPresenter, inline: true } });
