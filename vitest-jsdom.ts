// SPDX-FileCopyrightText: Copyright Orangebot, Inc. and Medplum contributors
// SPDX-License-Identifier: Apache-2.0

// Node 26 enables experimental Web Storage by default. That global can prevent
// jsdom from installing Storage. The flag is a no-op on Node 22/24 (already off).
export const jsdomExecArgv = ['--no-experimental-webstorage'];
