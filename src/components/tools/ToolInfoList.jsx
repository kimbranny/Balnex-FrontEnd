// A titled bullet list used for the "planned" and "safeguards" copy on tool pages.
export default function ToolInfoList({ title, items }) {
  return (
    <>
      <div className="section-heading">{title}</div>
      <ul className="tool-list">
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </>
  );
}
