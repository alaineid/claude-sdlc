"""Report optional tools visible to this interpreter, without loading the tools."""
import importlib.util
import sys


def main(names):
    if not names or any(not name.isidentifier() for name in names):
        raise SystemExit("Specify top-level Python module names")
    for name in dict.fromkeys(names):
        key = "available" if importlib.util.find_spec(name) else "unavailable"
        print(name, key)


if __name__ == "__main__":
    main(sys.argv[1:])
