declare module "bun" {
  namespace dns {
    function resolve(hostname: string): Promise<string[]>;
  }
}
