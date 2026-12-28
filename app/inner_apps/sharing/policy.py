"""Result links carry a versioned snapshot, never an execution grant."""
from .projection import check_projection, mask_paths, project


def prepare(doc, params):
    if doc['version'] != doc['latest'] or params['version'] != doc['version']:
        raise ValueError('version_conflict')
    if doc['trusted'] is not True or doc.get('deleted'):
        raise ValueError('permission_required')
    interactive = params.get('interactive', False)
    if type(interactive) is not bool:
        raise ValueError('invalid_input')
    # Older frontends submit these fields even when nothing is selected.
    if params.get('operations', []) != [] or params.get('bindings', {}) != {} or params.get('calls', 0) != 0:
        raise ValueError('result_only')
    config = {k: params.get(k, default) for k, default in (
        ('interactive', False), ('title', ''), ('columns', []), ('maskPaths', False),
        ('table', not interactive and doc['view'] == 'html'), ('total', False),
        ('hours', 24), ('replaceId', ''))}
    if (not isinstance(config['replaceId'], str) or type(config['table']) is not bool
            or type(config['total']) is not bool or type(config['maskPaths']) is not bool
            or type(config['hours']) is not int or not 1 <= config['hours'] <= 720):
        raise ValueError('invalid_input')
    masked = 0
    if interactive and config['maskPaths']:
        sample, masked = mask_paths(doc['data'])
        doc = dict(doc, data=sample)
    projection = project(doc, config)
    check_projection(doc, projection)
    config['table'] = projection['view'] == 'table'
    return config, projection, masked
