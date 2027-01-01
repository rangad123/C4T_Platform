import { serverFetchOrNull } from '@/lib/api/server'
import { HrFinancialYearPicker } from '@/components/hrms/HrFinancialYearPicker'
import { Panel } from '@/components/admin/Panel'
import { EmptyState } from '@/components/ds/admin/EmptyState'
import { Table, type TableColumn } from '@/components/ds/admin/Table'
import { StatusBadge } from '@/components/admin/StatusBadge'
import { Button } from '@/components/ds/core/Button'
import { ConfirmSubmit } from '@/components/admin/ConfirmSubmit'
import { OWN_LEAVE_NOTE, mayApproveOwnLeave } from '@/lib/hrms/own-leave'
import { cancelEmployeeLeave, decideLeaveRequest } from './actions'

interface BalanceRow {
  leaveType: { id: string; name: string }
  allocated: number
  annualDays: number
  accruesMonthly: boolean
  used: number
  remaining: number
}

interface RequestRow {
  id: string
  startDate: string
  endDate: string
  days: number
  reason: string | null
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED'
  leaveType: { id: string; name: string }
}

export async function LeavesTab({
  employeeId,
  detailPath,
  financialYear,
  canDecide,
}: {
  employeeId: string
  detailPath: string
  financialYear: string
  /** False on the viewer's own record: there, only a sole administrator may approve or cancel. */
  canDecide: boolean
}) {
  const [balances, requests] = await Promise.all([
    serverFetchOrNull<BalanceRow[]>(`hrms/employees/${employeeId}/leaves/balances`, {
      query: { financialYear },
    }),
    serverFetchOrNull<RequestRow[]>(`hrms/employees/${employeeId}/leaves/requests`),
  ])

  const actsOnOwn =
    !canDecide &&
    (requests ?? []).some((row) => row.status === 'PENDING' || row.status === 'APPROVED') &&
    (await mayApproveOwnLeave())

  const balanceColumns: readonly TableColumn<BalanceRow>[] = [
    { key: 'type', header: 'Leave type', render: (row) => row.leaveType.name },
    { key: 'allocated', header: 'Earned so far', render: (row) => row.allocated },
    { key: 'annual', header: 'For the year', render: (row) => row.annualDays },
    { key: 'used', header: 'Used', render: (row) => row.used },
    { key: 'remaining', header: 'Remaining', render: (row) => row.remaining },
  ]

  const requestColumns: readonly TableColumn<RequestRow>[] = [
    { key: 'type', header: 'Type', render: (row) => row.leaveType.name },
    {
      key: 'dates',
      header: 'Dates',
      render: (row) =>
        `${new Date(row.startDate).toLocaleDateString()} – ${new Date(row.endDate).toLocaleDateString()}`,
    },
    { key: 'days', header: 'Days', render: (row) => row.days },
    { key: 'reason', header: 'Reason', render: (row) => row.reason ?? '—' },
    { key: 'status', header: 'Status', render: (row) => <StatusBadge status={row.status} /> },
    {
      key: 'actions',
      header: '',
      align: 'right',
      interactive: true,
      render: (row) =>
        row.status === 'PENDING' && (canDecide || actsOnOwn) ? (
          <span style={{ display: 'inline-flex', gap: 'var(--space-3)' }}>
            <form action={decideLeaveRequest.bind(null, employeeId)}>
              <input type="hidden" name="financialYear" value={financialYear} />
              <input type="hidden" name="requestId" value={row.id} />
              <input type="hidden" name="status" value="APPROVED" />
              <Button type="submit" variant="secondary" size="sm" iconLeft="check-circle-2">
                Approve
              </Button>
            </form>
            {canDecide ? (
              <form action={decideLeaveRequest.bind(null, employeeId)}>
                <input type="hidden" name="financialYear" value={financialYear} />
                <input type="hidden" name="requestId" value={row.id} />
                <input type="hidden" name="status" value="REJECTED" />
                <Button type="submit" variant="secondary" size="sm" iconLeft="x">
                  Reject
                </Button>
              </form>
            ) : null}
          </span>
        ) : row.status === 'APPROVED' && (canDecide || actsOnOwn) ? (
          <form action={cancelEmployeeLeave.bind(null, employeeId)}>
            <input type="hidden" name="financialYear" value={financialYear} />
            <input type="hidden" name="requestId" value={row.id} />
            <ConfirmSubmit question="Cancel this approved leave?" size="sm" iconLeft="x">
              Cancel
            </ConfirmSubmit>
          </form>
        ) : null,
    },
  ]

  return (
    <>
      <HrFinancialYearPicker action={detailPath} section="leaves" financialYear={financialYear} />

      <Panel
        title="Balance"
        description={`For ${financialYear}. Casual and privilege leave are earned a month at a time, on the 1st, so the balance grows through the year.`}
      >
        {/* `null` is a failed read, not "none". */}
        {balances === null ? (
          <EmptyState icon="alert-triangle" title="The leave balance could not be loaded" />
        ) : balances.length > 0 ? (
          <Table
            ariaLabel="Leave balance"
            columns={balanceColumns}
            rows={balances}
            rowKey={(row) => row.leaveType.id}
          />
        ) : (
          <EmptyState icon="plane" title="No leave types configured" />
        )}
      </Panel>

      <Panel title="Requests" description={actsOnOwn ? OWN_LEAVE_NOTE : undefined}>
        {requests === null ? (
          <EmptyState icon="alert-triangle" title="The leave requests could not be loaded" />
        ) : requests.length > 0 ? (
          <Table
            ariaLabel="Leave requests"
            columns={requestColumns}
            rows={requests}
            rowKey={(row) => row.id}
          />
        ) : (
          <EmptyState icon="plane" title="No leave requests yet" />
        )}
      </Panel>
    </>
  )
}
