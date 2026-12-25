import { Field } from '@/components/ds/forms/Field'
import { Select } from '@/components/ds/forms/Select'

/**
 * A build's own "testers can see others' bugs" choice. It was a tick-box that saved an unticked box as
 * "no", so every saved build quietly overrode its project. The default is now "same as the project"
 * (null); the action reads it with `formInheritedBoolean`.
 */
export function BuildBugVisibilityField({
  id,
  value,
}: {
  id: string
  value: boolean | null | undefined
}) {
  return (
    <Field label="Testers can see bugs raised by others (this build)" htmlFor={id}>
      <Select
        id={id}
        name="testersCanSeeOtherBugs"
        defaultValue={value === true ? 'yes' : value === false ? 'no' : 'inherit'}
        options={[
          { value: 'inherit', label: 'Same as the project' },
          { value: 'yes', label: 'Yes' },
          { value: 'no', label: 'No' },
        ]}
      />
    </Field>
  )
}
