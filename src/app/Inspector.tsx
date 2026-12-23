import type { Net } from '../core/netlist.ts'
import type { Component } from '../core/project.ts'
import type { Selection } from './pick.ts'
import { counted } from './words.ts'

const HIDDEN_PARAMETERS = /^(PinUniqueId|Comment)$/i

export function ComponentPanel(props: { component: Component; sheetNames: string[]; onGo(selection: Selection): void }) {
  const { component, sheetNames, onGo } = props
  const parameters = Object.entries(component.parameters).filter(
    ([name, value]) => value && value !== '*' && !HIDDEN_PARAMETERS.test(name),
  )
  return (
    <section>
      <h2>{component.designator}</h2>
      <p className="lead">{component.value}</p>
      {component.description && <p>{component.description}</p>}
      <dl>
        <dt>Footprint</dt>
        <dd>{component.footprint || '–'}</dd>
        <dt>Sheet</dt>
        <dd>{[...new Set(component.places.map((p) => sheetNames[p.sheet]))].join(', ')}</dd>
        {parameters.map(([name, value]) => (
          <div key={name} className="pair">
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <h3>{counted(component.pins.length, 'pin')}</h3>
      <table>
        <tbody>
          {component.pins.map((pin) => (
            <tr key={pin.number}>
              <th scope="row">{pin.number}</th>
              <td className="pin-name">{pin.name === pin.number ? '' : pin.name}</td>
              <td>
                {pin.net ? (
                  <button type="button" className="link" onClick={() => onGo({ kind: 'net', name: pin.net })}>
                    {pin.net}
                  </button>
                ) : (
                  '–'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
}

export function NetPanel(props: {
  name: string
  nets: Net[]
  sheetNames: string[]
  valueOf(designator: string): string
  onGo(selection: Selection): void
  onSheet(index: number): void
}) {
  const { name, nets, sheetNames, valueOf, onGo, onSheet } = props
  if (!nets.length) {
    return (
      <section>
        <h2>{name}</h2>
        <p>This net is only on the PCB. The schematic has no net with this name.</p>
      </section>
    )
  }
  return nets.map((net, i) => {
    const aliases = net.aliases.filter((alias) => alias !== net.name)
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: separate nets may share a name
      <section key={i}>
        <h2>{net.name}</h2>
        {aliases.length > 0 && <p>Also named {aliases.join(', ')}</p>}
        <p className="chips">
          {net.geometry.map(({ sheet }) => (
            <button type="button" key={sheet} onClick={() => onSheet(sheet)}>
              {sheetNames[sheet]}
            </button>
          ))}
        </p>
        <h3>{counted(net.pins.length, 'pin')}</h3>
        <table>
          <tbody>
            {net.pins.map((pin) => (
              <tr key={`${pin.designator}.${pin.pin}`}>
                <th scope="row">
                  <button type="button" className="link" onClick={() => onGo({ kind: 'component', name: pin.designator })}>
                    {pin.designator}
                  </button>
                  .{pin.pin}
                </th>
                <td className="pin-name">{pin.pinName === pin.pin ? '' : pin.pinName}</td>
                <td>{valueOf(pin.designator)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    )
  })
}
