# The omp host puts this directory first on PYTHONPATH for the programs it runs:
# log what the interpreter changes (`_omp_pyhook`), take the directory off
# sys.path again, and run the `sitecustomize` this one shadows. Python 2 reads
# this file too: keep it in syntax both understand.
import os
import sys

_here = os.path.dirname(os.path.abspath(__file__))
try:
    import _omp_pyhook

    _omp_pyhook.install()
except Exception:
    pass
sys.path[:] = [entry for entry in sys.path if os.path.abspath(entry or os.curdir) != _here]
_self = sys.modules.pop("sitecustomize", None)
try:
    import sitecustomize  # noqa: F401  (the interpreter's own, if any)
except ImportError as error:
    if getattr(error, "name", "sitecustomize") != "sitecustomize":
        raise
    sys.modules["sitecustomize"] = _self
