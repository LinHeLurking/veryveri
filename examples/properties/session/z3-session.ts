import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';

export interface SolverReply {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
  delimited?: boolean;
}

interface Request {
  finish: (reply: SolverReply) => void;
  marker: string;
  stdout: string;
  stderr: string;
}

/** Independent SMT programs share the executable. Each starts with reset, and its archived
 * query is still a complete standalone program that can be replayed with a fresh process. */
export class Z3Session {
  private child?: ChildProcessWithoutNullStreams;
  private pending?: Request;
  private idle?: NodeJS.Timeout;
  private queue: Promise<void> = Promise.resolve();

  constructor(private executable: string) {}

  run(query: string, timeout: number): Promise<SolverReply> {
    const next = this.queue.then(() => this.request(query, timeout));
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private start(): ChildProcessWithoutNullStreams {
    const child = spawn(this.executable, ['-in', '-smt2'], { stdio: 'pipe' });
    this.child = child;
    const fail = (error: string, code: number | null = null, signal: NodeJS.Signals | null = null) => {
      if (child !== this.child) return;
      this.child = undefined;
      const request = this.pending;
      if (request) request.finish({ stdout: request.stdout, stderr: request.stderr, code, signal, error });
      child.kill('SIGKILL');
    };
    child.once('error', (err) => fail(err.message));
    child.once('close', (code, signal) => fail('Z3 exited before the query delimiter', code, signal));
    child.stdin.on('error', (err) => fail(err.message));
    child.stderr.setEncoding('utf8').on('data', (part: string) => {
      if (child !== this.child || !this.pending) return;
      this.pending.stderr += part;
      if (this.pending.stderr.length > 16 * 1024 * 1024) fail('Z3 standard error exceeded the output limit');
    });
    child.stdout.setEncoding('utf8').on('data', (part: string) => {
      const r = this.pending;
      if (child !== this.child || !r) return;
      r.stdout += part;
      if (r.stdout.length > 16 * 1024 * 1024) return fail('Z3 response exceeded the output limit');
      const ending = r.marker + '\n';
      if (r.stdout.endsWith(ending))
        r.finish({
          stdout: r.stdout.slice(0, -ending.length),
          stderr: r.stderr,
          code: null,
          signal: null,
          delimited: true,
        });
    });
    return child;
  }

  private request(query: string, timeout: number): Promise<SolverReply> {
    clearTimeout(this.idle);
    const child = this.child ?? this.start();
    return new Promise((resolve) => {
      const marker = 'vv_end_' + randomUUID();
      const timer = setTimeout(() => {
        const request = this.pending!;
        this.child = undefined;
        child.kill('SIGKILL');
        request.finish({
          stdout: request.stdout,
          stderr: request.stderr,
          code: null,
          signal: 'SIGKILL',
          error: 'Z3 process timed out',
        });
      }, timeout + 2000);
      this.pending = {
        marker,
        stdout: '',
        stderr: '',
        finish: (reply) => {
          clearTimeout(timer);
          this.pending = undefined;
          if (this.child === child) {
            this.idle = setTimeout(() => {
              this.child = undefined;
              child.stdin.end('(exit)\n');
            }, 100);
          }
          resolve(reply);
        },
      };
      child.stdin.write('(reset)\n' + query + '(echo "' + marker + '")\n');
    });
  }
}
