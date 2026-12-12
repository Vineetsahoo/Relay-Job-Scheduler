const base = { preset: 'ts-jest', testEnvironment: 'node' };

module.exports = {
  projects: [
    {
      ...base,
      displayName: 'unit',
      roots: ['<rootDir>/tests/unit'],
    },
    {
      ...base,
      displayName: 'integration',
      roots: ['<rootDir>/tests/integration'],
      testTimeout: 30000,
    },
  ],
};
