"""Reference for the validation prefix of processOutcomes."""
from dataclasses import dataclass

@dataclass
class Operand:
    sort: str
    items: list
    plain: bool
    fields: dict

class TrappedOperand:
    def __init__(self, name, observations):
        self.name, self.observations = name, observations

    def __getattr__(self, key):
        self.observations.append([self.name, key])
        raise RuntimeError(self.name)

class ThrowingIterator(list):
    def __init__(self, observations):
        self.observations = observations

    def __iter__(self):
        self.observations.append(['iterator', 'next'])
        raise RuntimeError('iterator')

def outcomes(args):
    # These archived paths all have length three. The iterator case raises before
    # the length test in either runtime.
    file, argv, options = args
    if (len(args) != 3 or file.sort != 'String' or argv.items is None
            or not all(item.sort == 'String' for item in argv.items)
            or not options.plain or options.fields['encoding']['constant'] != 'utf8'):
        return 'rejected'
    if any(key != 'encoding' or item['sort'] != 'String' for key, item in options.fields.items()):
        return 'unsupported options'
    return 'exit,signal,system error,throw'

def observe(profile):
    log = []
    file = Operand('String', [], False, {})
    values = {'hole': None, 'file': file, 'argv': Operand('', [file], False, {}),
              'options': Operand('', [], True, {'encoding':{'sort':'String', 'constant':'utf8'}})}
    if profile == ['throwing iterator']:
        args = ThrowingIterator(log)
    else:
        args = [TrappedOperand(label,log) if label.startswith('custom-') else values[label] for label in profile]
    try:
        result = outcomes(args)
    except AttributeError as error:
        names = {'sort':'file', 'items':'argv', 'plain':'options'}
        if error.obj is not None or error.name not in names:
            raise
        result = 'missing-' + names[error.name]
    except RuntimeError as error:
        result = str(error)
    return [result,log]
