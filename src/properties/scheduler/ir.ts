import type { Loc } from '../../ir.js';

export type Handler = 'run' | 'continuation' | 'request' | 'reply' | 'adopt' | 'release';
export type Opcode = 'submit run' | 'call request' | 'register Promise continuation' | 'publish queue tail' | 'return run Promise' |
  'this.request.start' | 'install pending' | 'write query and delimiter' | 'observe pending' | 'delimiter invokes finish' |
  'this.request.end (clear pending)' | 'resolve request Promise' | 'continuation adopts settled request' | 'queue-tail reaction settles';
export interface Instruction { op: Opcode; source: Loc }
export interface SessionFragment {
  instructions: Record<Handler, Instruction[]>;
  receiver: 'queue' | 'direct' | 'resolved';
  publishTail: boolean;
  sites: Record<'initial' | 'run' | 'requestCall' | 'tail' | 'returned' | 'request' | 'install' | 'write' |
    'listener' | 'selectPending' | 'reply' | 'cleanup' | 'resolve', Loc>;
}

export interface SchedulerIR {
  entry: string;
  typescriptVersion: string;
  origin: Loc;
  operation: Loc;
  environment: Loc;
  sourceMap: Loc[];
  fragment: SessionFragment | null;
  diagnostic: { message: string; loc: Loc } | null;
}
