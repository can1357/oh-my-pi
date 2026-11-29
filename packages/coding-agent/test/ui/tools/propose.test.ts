import "../../../src/ui/styles/tools/propose";
import { proposePresenter, reportIssuePresenter } from "../../../src/ui/tools/propose";
import { toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/propose", name: "propose", presenter: proposePresenter });
toolScreenSuite({ dir: "tools/report_issue", name: "report_issue", presenter: reportIssuePresenter });
