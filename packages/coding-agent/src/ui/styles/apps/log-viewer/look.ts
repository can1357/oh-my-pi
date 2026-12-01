/** `omp.app.logs`: the log viewer's framed list of raw log lines; pointer events go to the viewer. */
import { defineViewerRole } from "../viewer/frame";

defineViewerRole("picker", "omp.app.logs");
