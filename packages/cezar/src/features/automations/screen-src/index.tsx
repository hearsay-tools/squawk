import './automations.css'
import { Route, Routes } from 'react-router'
import { AutomationsRoute } from './automations-route'
import { MissingPage } from './missing-page'

export default function AutomationsScreen() {
  return (
    <Routes>
      <Route index element={<AutomationsRoute />} />
      <Route path="new" element={<AutomationsRoute mode="new" />} />
      <Route path=":automationId" element={<AutomationsRoute mode="edit" />} />
      <Route path=":automationId/log" element={<AutomationsRoute mode="log" />} />
      <Route path="*" element={<MissingPage />} />
    </Routes>
  )
}
