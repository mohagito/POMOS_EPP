/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { AuthProvider } from './context/AuthContext.tsx';
import { ProductionEntryPage } from './pages/ProductionEntry/ProductionEntryPage.tsx';

export default function App() {
  return (
    <AuthProvider>
      <ProductionEntryPage />
    </AuthProvider>
  );
}
