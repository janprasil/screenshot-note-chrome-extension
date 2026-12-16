export interface BuildEnvironment {
  out: string;
  host: string;
  id: string;
  key: string | null;
  suffix: string;
}
export declare const ENVIRONMENTS: Record<'production' | 'staging' | 'local', BuildEnvironment>;
