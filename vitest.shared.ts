import swc from 'unplugin-swc';

// Nest dependency injection needs emitDecoratorMetadata, which esbuild/oxc do not provide.
export const swcPlugin = swc.vite({
  module: { type: 'es6' },
  jsc: {
    target: 'es2023',
    parser: { syntax: 'typescript', decorators: true },
    transform: { legacyDecorator: true, decoratorMetadata: true },
  },
});
