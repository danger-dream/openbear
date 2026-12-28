"""Bounded static inspection. Never import, exec or evaluate application modules."""
import ast
import json
import sys
import warnings


def inspect(files):
    entry = None
    warnings.simplefilter('ignore')
    for name, text in files.items():
        tree = ast.parse(text, name)
        compile(tree, name, 'exec')  # Also catches e.g. top-level return.
        if name == 'backend/main.py':
            for item in tree.body:
                if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)) and item.name == 'run':
                    entry = item.args
        for node in ast.walk(tree):
            modules = []
            if isinstance(node, ast.Import):
                modules = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                modules = [node.module]
            for module in modules:
                root = module.partition('.')[0]
                if root not in sys.stdlib_module_names and root not in ('ob', 'backend'):
                    return 'dependency_missing'
                if root == 'backend' and '.' in module:
                    path = module.replace('.', '/')
                    if path + '.py' not in files and not any(k.startswith(path + '/') for k in files):
                        return 'dependency_missing'
    if (not entry or len(entry.args + entry.posonlyargs) - len(entry.defaults) > 2
            or any(v is None for v in entry.kw_defaults)):
        return 'invalid_handler'
    return 'ok'


if __name__ == '__main__':
    try:
        if sys.platform == 'linux':
            import resource
            resource.setrlimit(resource.RLIMIT_AS, (192 << 20, 192 << 20))
            resource.setrlimit(resource.RLIMIT_CPU, (2, 2))
            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        print(inspect(json.load(sys.stdin)))
    except (SyntaxError, TypeError, ValueError, RecursionError, OverflowError, MemoryError):
        print('invalid_python')
