export function remainingSessions(query: (text: string, values: unknown[]) => Promise<{ rows: { count: number }[] }>, names: string[], options?: { timeoutMs?: number }): Promise<number>;
export function dropIdleDatabase(query: (text: string, values: unknown[]) => Promise<unknown>, name: string, options?: { timeoutMs?: number }): Promise<void>;
