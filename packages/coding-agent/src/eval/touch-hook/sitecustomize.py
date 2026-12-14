# The omp host puts this directory first on PYTHONPATH for the programs it runs:
# log what the interpreter changes (`_omp_pyhook`), take the directory and the
# hook module out of the program's sight again, keep the agent's
# PYTHONUNBUFFERED from the processes the program starts, and run the
# `sitecustomize` this one shadows. Python 2 reads this file too: keep it in
# syntax both understand.
import os
import sys

# The shell hands the agent's value (`2`; crates/shell/src/host/python.rs) only
# to the program it launched. A warm spare (`~OMP_WARM_PAD`) drops it once its
# job arrives (warm/boot.py): unsetting it while the spare starts would shrink
# the environment block the spare rewrites.
if os.environ.get("PYTHONUNBUFFERED") == "2" and "~OMP_WARM_PAD" not in os.environ:
    del os.environ["PYTHONUNBUFFERED"]

_here = os.path.dirname(os.path.abspath(__file__))
try:
    import _omp_pyhook

    _omp_pyhook.install()
except Exception:
    pass
sys.path[:] = [entry for entry in sys.path if os.path.abspath(entry or os.curdir) != _here]
sys.modules.pop("_omp_pyhook", None)
_self = sys.modules.pop("sitecustomize", None)
try:
    import sitecustomize  # noqa: F401  (the interpreter's own, if any)
except ImportError as error:
    if getattr(error, "name", "sitecustomize") != "sitecustomize":
        raise
    sys.modules["sitecustomize"] = _self
